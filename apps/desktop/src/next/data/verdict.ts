import type { Item, PullRequest } from '../../types';

/**
 * A reviewer's verdict, as the last line of its report says it: "Verdict: approved" when nothing
 * it found blocks the change, "Verdict: changes asked" when something must change first. River
 * asks every reviewer for that line (core `warps.rs`, `SpawnRole::Reviewer`), so the user can
 * read one word instead of opening the report.
 */
export type Verdict = 'approved' | 'changes';

export interface Review {
  verdict: Verdict;
  /** The report it closes, as it reached the thread that asked for it. */
  item: Item;
}

/** "Verdict: approved", "**Verdict:** Changes asked", "> verdict — changes" and the like. */
const LINE =
  /^[\s>*_`#-]*verdict[\s*_`]*[:—–-][\s*_`]*(approved|approve|changes(?:\s+asked)?|changes requested)\b/i;

/** The verdict a report ends with: its last verdict line, or none when it has no such line. */
export function verdictOf(text: string): Verdict | undefined {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = LINE.exec(lines[index]);
    if (match) return match[1].toLowerCase().startsWith('approve') ? 'approved' : 'changes';
  }
  return undefined;
}

/** The newest review among `items`: a report another thread sent back with a verdict line. */
export function latestReview(items: readonly Item[]): Review | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind !== 'peer' || !item.from) continue;
    if (item.peer && item.peer.kind !== 'result' && item.peer.kind !== 'message') continue;
    const verdict = verdictOf(item.text);
    if (verdict) return { verdict, item };
  }
  return undefined;
}

/**
 * The review that speaks for `pr` as it stands now: the newest one among its thread's `items`
 * that names the pull request's head commit. A reviewer reports the commits it read, so a review
 * that names none of them, or only older ones, says nothing about what the pull request holds now
 * and is left out rather than shown as if it did.
 */
export function reviewOfPr(items: readonly Item[], pr: PullRequest): Review | undefined {
  const head = pr.headRefOid?.toLowerCase();
  if (!head || head.length < 7) return undefined;
  const review = latestReview(items);
  if (!review) return undefined;
  const named =
    reportOf(items, review.item)
      .toLowerCase()
      .match(/\b[0-9a-f]{7,40}\b/g) ?? [];
  return named.some((sha) => head.startsWith(sha)) ? review : undefined;
}

/** A long report arrives in parts, one item each: all of them, for the item that closes it. */
function reportOf(items: readonly Item[], last: Item): string {
  const request = last.peer?.requestId;
  if (!request) return last.text;
  return items
    .filter((item) => item.from === last.from && item.peer?.requestId === request)
    .map((item) => item.text)
    .join('\n');
}

/** The verdict in the user's words. */
export const verdictWords = (verdict: Verdict) =>
  verdict === 'approved' ? 'Approved' : 'Changes asked';
