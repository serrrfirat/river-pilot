import type { Item } from '../../types';
import { isTalk } from '../conversation/talk';

/** Something the Chief did during a call that the voice tells the user about. */
export interface ChiefNews {
  id: string;
  /** What the voice model is told, without the `[CHIEF]` mark. */
  note: string;
  /** An answer of the Chief's, or something it waits on the user for. */
  kind: 'answer' | 'needs';
}

/**
 * What in the Chief's transcript `items` the call has not told yet, oldest first: each finished
 * answer the Chief gave the user, and each question or approval it waits on, which the user answers
 * on screen. What the Chief says to its threads stays out, as it does in the conversation. Every
 * item read is added to `seen`, so nothing is told twice; seed `seen` with the transcript as the
 * call starts, so nothing from before it is.
 */
export function chiefNews(items: readonly Item[], seen: Set<string>): ChiefNews[] {
  const news: ChiefNews[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    if (item.kind === 'assistant') {
      // A message still being written is read once it is done.
      if (item.state === 'running') continue;
      seen.add(item.id);
      if (isTalk(item, 'chief') || !item.text.trim()) continue;
      news.push({ id: item.id, note: item.text, kind: 'answer' });
    } else if (item.kind === 'question' || item.kind === 'approval') {
      seen.add(item.id);
      if (item.state !== 'pending') continue;
      const what = item.kind === 'approval' ? 'an approval' : 'an answer';
      news.push({
        id: item.id,
        note: `Waiting on the user for ${what}, on screen (talking approves nothing): ${item.text}`,
        kind: 'needs',
      });
    } else {
      seen.add(item.id);
    }
  }
  return news;
}
