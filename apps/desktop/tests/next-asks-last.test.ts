import { expect, it } from 'vitest';
import { asksLast } from '../src/next/conversation/asks';
import type { Item } from '../src/types';

const item = (id: string, kind: Item['kind']): Item =>
  ({ id, threadId: 't', kind, state: 'complete', text: id }) as Item;

it('shows a question after the answer of its turn, not above it', () => {
  const entries = [
    item('ask', 'user'),
    item('pick', 'question'),
    item('why', 'assistant'),
    item('more', 'assistant'),
    item('next', 'user'),
    item('reply', 'assistant'),
  ];
  expect(asksLast(entries).map((entry) => entry.id)).toEqual([
    'ask',
    'why',
    'more',
    'pick',
    'next',
    'reply',
  ]);
});

it('keeps several cards in order and stops at talk between threads', () => {
  const entries = [
    item('ask', 'user'),
    item('allow', 'approval'),
    item('pick', 'question'),
    item('why', 'assistant'),
    { kind: 'talk' as const, id: 'talk-1', entries: [] },
    item('later', 'assistant'),
  ];
  expect(asksLast(entries).map((entry) => entry.id)).toEqual([
    'ask',
    'why',
    'allow',
    'pick',
    'talk-1',
    'later',
  ]);
});

it('returns the same list when there is nothing to move', () => {
  const entries = [item('ask', 'user'), item('why', 'assistant')];
  expect(asksLast(entries)).toBe(entries);
});
