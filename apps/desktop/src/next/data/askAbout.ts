import type { HumanNeed } from '../../NeedsYou';
import { reportUnscoped } from '../../report';
import type { DailyBlock, NeedsYouNotice, Thread } from '../../types';
import { send } from './actions';

/** About as much of a card's own words as a question about it carries. */
const LIMIT = 1500;

/** `text` cut at the last line or sentence end before `LIMIT`. */
function clip(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= LIMIT) return trimmed;
  const head = trimmed.slice(0, LIMIT);
  const end = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('. '));
  return `${(end > LIMIT / 2 ? head.slice(0, end + 1) : head).trimEnd()} …`;
}

/** Lines as one Markdown quote, its blank lines kept as quoted breaks. */
function quoted(lines: readonly string[]): string {
  return lines
    .join('\n')
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

const linkWords = (text: string) => text.replace(/[[\]\\]/g, (mark) => `\\${mark}`);

/** What a card about River Pilot itself says, quoted for the Chief of Staff. */
export function aboutNotice(notice: NeedsYouNotice, kind: string): string {
  return quoted([`Needs you · ${kind}`, `**${notice.title}**`, clip(notice.text)]);
}

/**
 * What a thread's card says, quoted for the Chief of Staff: what kind it is,
 * the thread it came from as a link the Chief can read, its question and the
 * words it was posted with.
 */
export function aboutNeed(
  need: HumanNeed,
  {
    kind,
    headline,
    project,
    shown,
    pr,
  }: {
    kind: string;
    headline: string;
    project?: string;
    /** What the card shows in place of its own words, such as a proposed memory as it stands. */
    shown?: string;
    /** The pull request it is about, linked so the Chief can read it, or merge it when told to. */
    pr?: string;
  },
): string {
  const from = `[${linkWords(need.threadTitle || 'its thread')}](thread:${need.threadId})`;
  const words = clip(shown ?? (need.context || need.body || ''));
  return quoted(
    [
      `Needs you · ${kind} from ${from}${project ? ` in ${project}` : ''}`,
      `**${headline}**`,
      need.blockedOn && !words.includes(need.blockedOn) ? need.blockedOn : '',
      words,
      pr && !words.includes(pr) ? pr : '',
    ].filter(Boolean),
  );
}

/** What an item on Daily says, quoted for the Chief of Staff: its day and its words. */
export function aboutItem(item: Pick<DailyBlock, 'date' | 'text'>, by?: string): string {
  return quoted([
    `Daily · ${item.date}${by ? ` · written by ${by}` : ''}`,
    clip(item.text.replace(/\s*\n\s*/g, ' ')),
  ]);
}

/**
 * Sends the Chief of Staff the user's `words` under the card they are about.
 * The card shows the message and its answer where it is, read back from the
 * Chief's conversation (`cardTalk.ts`). Rejects when it could not be sent.
 */
export function talkToChief(
  chief: Pick<Thread, 'id'>,
  about: string,
  words: string,
): Promise<void> {
  return send(chief, `${about}\n\n${words.trim()}`).catch((error: unknown) => {
    reportUnscoped(error);
    throw error;
  });
}
