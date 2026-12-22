// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HumanNeed } from '../src/NeedsYou';
import { answer } from '../src/next/data/actions';
import { aboutNeed } from '../src/next/data/askAbout';
import { afterAnswer, saidAbout } from '../src/next/data/cardTalk';
import { appStore } from '../src/next/data/store';
import { NeedsPage } from '../src/next/pages/NeedsPage';
import { quickOptions } from '../src/next/pages/QuickPick';
import type { Item, Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/next/data/actions', async (original) => ({
  ...(await original<object>()),
  answer: vi.fn(async () => {}),
}));

const chief = {
  id: 'chief',
  title: 'Chief of Staff',
  cwd: '/home/dev/Documents/Chief of Staff',
  status: 'idle',
  placement: 'active',
  delegate: true,
} as Thread;

const decision = (id: string, question: string, options: string[], more = {}): HumanNeed =>
  ({
    id: `decision:chief:${question}`,
    kind: 'decision',
    declaredKind: 'decision',
    dismissed: false,
    version: id,
    title: question,
    url: 'thread:chief',
    threadId: 'chief',
    threadTitle: 'Chief of Staff',
    since: '2026-12-22T07:05:00Z',
    itemId: id,
    blockedOn: 'The release waits for this.',
    context: 'It stays off until you turn it on.',
    recommendation: 'Merge it',
    question: {
      id,
      threadId: 'chief',
      kind: 'question',
      state: 'pending',
      text: question,
      request: { id, question: true, blocking: false, questions: [{ id, question, options }] },
    },
    ...more,
  }) as HumanNeed;

const merge = decision('merge', 'Can sign-in with a code be merged?', ['Not yet', 'Merge it']);
const gap = decision('gap', 'How should we close the gap?', ['Merge it', 'Hold']);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(answer).mockReset().mockResolvedValue(undefined);
  appStore.set({ threads: [chief], notices: [], needsHuman: [] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ threads: [] });
});

const show = (needs: HumanNeed[]) =>
  react(async () => root.render(<NeedsPage needs={needs} projects={[]} />));
const buttons = () =>
  [...host.querySelectorAll('.ic-acts .btn')].map((each) => each.firstChild?.textContent);
const click = (text: string) =>
  react(async () =>
    [...host.querySelectorAll('button')]
      .find((each) => (each.firstChild?.textContent ?? '') === text)!
      .click(),
  );

it('settles a decision with one click, the recommended way first, and stays on what comes of it', async () => {
  await show([merge, gap]);
  expect(host.querySelector('.ic-rec')?.textContent).toBe('Chief of Staff recommends Merge it');
  expect(buttons()).toEqual(['Merge it', 'Not yet']);
  await click('Merge it');
  expect(answer).toHaveBeenCalledExactlyOnceWith('chief', 'merge', {
    merge: { selected: ['Merge it'], text: '' },
  });
  // The host takes the card away; it stays here, no longer counted.
  await show([gap]);
  expect(host.querySelector('.dec-q')?.textContent).toBe('Can sign-in with a code be merged?');
  expect(host.querySelector('.ic-out')?.textContent).toContain('You chose Merge it');
  expect(host.querySelector('.th-meta')?.textContent).toContain('1 waiting');
  expect(host.querySelector('.nd.is-done')?.textContent).toContain('Decided');
  await click('Next');
  expect(host.querySelector('.dec-q')?.textContent).toBe('How should we close the gap?');
  expect(host.querySelectorAll('.nd')).toHaveLength(1);
});

it('takes the card back when the answer doesn’t land, and shows one asked again', async () => {
  vi.mocked(answer).mockRejectedValueOnce(new Error('The host is gone'));
  await show([merge]);
  await click('Merge it');
  expect(host.querySelector('.ic-out')).toBeNull();
  expect(buttons()).toEqual(['Merge it', 'Not yet']);

  await click('Not yet');
  expect(host.querySelector('.ic-out')).not.toBeNull();
  await show([{ ...merge, version: 'merge-2' }]);
  expect(host.querySelector('.ic-out')).toBeNull();
  expect(host.querySelector('.th-meta')?.textContent).toContain('1 waiting');
});

it('keeps the whole form for what a button can’t say, and on request', async () => {
  const long = decision('long', 'Which?', ['x'.repeat(41), 'Merge it']);
  expect(quickOptions(long, long.question!)).toBeUndefined();
  const four = decision('four', 'Which?', ['a', 'b', 'c', 'd']);
  expect(quickOptions(four, four.question!)).toBeUndefined();
  await show([merge]);
  await click('Answer in my own words');
  expect(host.querySelector('.qs textarea')).not.toBeNull();
});

const item = (id: string, kind: Item['kind'], text: string, more: Partial<Item> = {}): Item => ({
  id,
  threadId: 'chief',
  kind,
  text,
  state: 'complete',
  ...more,
});

it('reads what was said about a card from the conversation, whatever else was said there', () => {
  const about = (context: string, threadTitle = 'Chief of Staff') =>
    aboutNeed({ ...merge, context, threadTitle }, { kind: 'Decision', headline: merge.title });
  const items = [
    item('u1', 'user', `${about('Before.', 'Chief')}\n\nWhat was the problem?`),
    item('w1', 'assistant', 'I’ll look.', { display: 'background' }),
    item('a1', 'assistant', 'A code worked for too long.'),
    item('p1', 'peer', 'Captain: done', { from: 'cap' }),
    item('a2', 'assistant', 'Thanks, captain.'),
    item(
      'u2',
      'user',
      `${aboutNeed(gap, { kind: 'Decision', headline: gap.title })}\n\nAnother card`,
    ),
    item('a3', 'assistant', 'About the other card.'),
    item('u3', 'user', `${about('Now.')}\n\nMerge it tonight\ninstead`),
  ];
  // The card's own words and its thread's name have changed since; it is the same card.
  expect(saidAbout(items, about('Now.'), true)).toEqual([
    { id: 'u1', words: 'What was the problem?', reply: items[2], open: false },
    { id: 'u3', words: 'Merge it tonight\ninstead', open: true },
  ]);
});

it('follows a decision to what the thread did with it', () => {
  const answered = item('answer-merge', 'user', 'Merge it', {
    message: { type: 'answer', question: 'merge', questions: [], via: 'needs' } as never,
  });
  const done = item('a1', 'assistant', 'Merged. It stays off.');
  expect(afterAnswer([], 'merge', false)).toEqual({ open: true });
  expect(afterAnswer([answered], 'merge', true)).toEqual({ open: true });
  expect(afterAnswer([answered, done], 'merge', false)).toEqual({ reply: done, open: false });
  // Work on something else is not about it.
  expect(afterAnswer([answered, done, item('u', 'user', 'Next')], 'merge', true)).toEqual({
    reply: done,
    open: false,
  });
});
