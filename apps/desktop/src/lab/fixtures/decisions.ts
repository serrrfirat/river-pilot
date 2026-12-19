import type { Decision } from '../../next/data/decisions';
import type { TranscriptPage } from '../../transcripts';
import type { Item, Thread } from '../../types';

/**
 * The calls that shaped the recorded project, written by hand: what its
 * workers and the Chief of Staff decided under the user's orders and what
 * the user decided in Needs you and told the Chief, each with its reason,
 * as `find_decisions` lists them. Times count back from when the lab opens.
 * The Chief's conversation ends with the user asking why, and its answer
 * links the decision as a card. Not recorded from a host.
 */
export function decisionsLab(threads: readonly Thread[], chief: Thread, page: TranscriptPage) {
  const titled = (start: string) => threads.find((thread) => thread.title.startsWith(start));
  const extrema = titled('Explain the extrema');
  const review = titled('Review billing webhook');
  const audit = titled('Nightly dependency audit');
  const dark = titled('Dark mode for the settings');
  const memory = titled('Investigate memory growth');
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const all: Decision[] = [];
  const add = (
    thread: Thread | undefined,
    decision: Omit<Decision, 'threadId' | 'threadTitle'>,
  ) => {
    if (thread) all.push({ ...decision, threadId: thread.id, threadTitle: thread.title });
  };
  add(review, {
    id: 'lab-decision-review',
    at: ago(14),
    by: 'agent',
    title: 'Sent the retry fix back with one blocker',
    why: 'A retry could charge a card twice when the first answer came after the timeout, so it asked for an idempotency key on every attempt.',
    under: 'Reviewers send work back on their own. Only the merge waits for you.',
    refs: ['https://github.com/sample/billing/pull/41'],
  });
  add(memory, {
    id: 'lab-decision-leak',
    at: ago(38),
    by: 'agent',
    title: 'Ruled out the chart cache as the leak',
    why: 'Memory still grows 40 MB an hour with the cache turned off, so it is looking at the event listeners next.',
    under: 'Your orders let agents act for you.',
    refs: ['8a4f21c'],
  });
  add(dark, {
    id: 'lab-decision-dark',
    at: ago(52),
    by: 'agent',
    title: 'Followed the system setting for dark mode by default',
    why: 'Most people never open the setting. Following the system shows dark mode to everyone who already asked their computer for it.',
    under: 'Your orders let agents act for you.',
    refs: ['5d2b7e1', 'src/settings/theme.ts'],
    undo: 'The settings page starts in light mode again.',
  });
  add(audit, {
    id: 'need:lab-need-lodash',
    need: 'lab-need-lodash',
    at: ago(95),
    by: 'you',
    where: 'needs',
    title: 'Upgrade lodash past the advisory now?',
    why: 'The advisory covers the template function the release notes use.',
    refs: [],
    result: 'Upgrade now',
  });
  add(chief, {
    id: 'lab-decision-review-thread',
    at: ago(140),
    by: 'agent',
    title: 'Started a second thread to review the billing retries',
    why: 'The fix changes how cards are charged, so another agent reads it before anything merges.',
    under: 'Your orders ask for a review before anything that touches payments.',
    refs: [],
    about: extrema ? [extrema.id] : [],
  });
  add(extrema, {
    id: 'lab-decision-extrema',
    at: ago(60 * 20),
    by: 'agent',
    title: 'Kept the extrema search in the worker, not in the page',
    why: 'The page redraws every second. Searching there would stall the chart while it looks for the next high tide.',
    under: 'Your orders let agents act for you.',
    refs: ['src/extrema.ts'],
  });
  add(chief, {
    id: 'lab-decision-one-pr',
    at: ago(60 * 26),
    by: 'you',
    title: 'One pull request for each fix',
    why: 'So each one is reviewed and merged on its own.',
    refs: [],
    about: extrema ? [extrema.id] : [],
  });

  const answer = (input: { threads?: string[]; ids?: string[]; limit?: number } = {}) => {
    const wanted = input.threads && new Set(input.threads);
    const decisions = all
      .filter(
        (decision) =>
          (!wanted ||
            wanted.has(decision.threadId) ||
            !!decision.about?.some((id) => wanted.has(id))) &&
          (!input.ids || input.ids.includes(decision.id)),
      )
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, input.limit ?? 50);
    return { decisions };
  };

  // The user asks the Chief why, and its answer carries the decision.
  const last = page.items.at(-1);
  let seq = (last && 'seq' in last && typeof last.seq === 'number' ? last.seq : 200_000) + 1;
  const item = (id: string, kind: 'user' | 'assistant', text: string, minutes: number): Item => ({
    id,
    threadId: chief.id,
    at: ago(minutes),
    seq: seq++,
    state: 'complete',
    display: 'reply',
    kind,
    text,
    ...(kind === 'user' && { message: { type: 'text', text } }),
  });
  const asked = item(
    'lab-why-dark',
    'user',
    'Why does the settings page follow the system theme now?',
    3,
  );
  const said = item(
    'lab-why-dark-answer',
    'assistant',
    dark
      ? `${dark.title} decided it under your orders. Most people never open the setting, and following the system shows dark mode to everyone who already asked their computer for it. You can undo it from the decision.\n\n[Followed the system setting for dark mode by default](decision:lab-decision-dark)`
      : 'I found no decision that matches. Name its project, a pull request or a thread, and I’ll look again.',
    2,
  );
  return {
    answer,
    page: { ...page, items: [...page.items, asked, said], latestReplyId: said.id },
  };
}
