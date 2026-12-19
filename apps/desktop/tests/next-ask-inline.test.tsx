// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { answer, approve } from '../src/next/data/actions';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { AskCard } from '../src/next/pages/AskForms';
import type { Item, NeedsHuman, Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/next/data/actions', () => ({
  answer: vi.fn(async () => {}),
  approve: vi.fn(async () => {}),
  explain: vi.fn(async () => {}),
}));

const thread = {
  id: 'retries',
  title: 'Review the retries',
  cwd: '/home/dev/Projects/web',
  status: 'waiting',
} as Thread;

const question: Item = {
  id: 'window',
  threadId: thread.id,
  kind: 'question',
  state: 'pending',
  text: 'Retry for 72 hours or 24?',
  at: '2026-12-19T08:00:00Z',
  request: {
    id: 'window',
    question: true,
    blocking: false,
    questions: [
      { id: 'window', question: 'Retry for 72 hours or 24?', options: ['72 hours', '24 hours'] },
    ],
  },
};

const need: NeedsHuman = {
  id: 'decision:retries:window',
  kind: 'decision',
  declaredKind: 'decision',
  dismissed: false,
  version: 'window',
  title: question.text,
  url: `thread:${thread.id}`,
  threadId: thread.id,
  threadTitle: thread.title,
  since: question.at!,
  itemId: question.id,
  question,
  recommendation: '72 hours',
};

const approval: Item = {
  id: 'install',
  threadId: thread.id,
  kind: 'approval',
  state: 'pending',
  text: 'npm install --save-dev typescript',
  at: '2026-12-19T08:00:00Z',
  request: { id: 'install-request', question: false },
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetPlace({ page: 'thread', id: thread.id });
  appStore.set({ threads: [thread], needsHuman: [need] });
  vi.mocked(answer).mockClear();
  vi.mocked(approve).mockClear();
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ needsHuman: [] });
});

async function render(item: Item) {
  await react(async () => {
    root.render(<AskCard key={item.id} item={item} thread={thread} />);
  });
}

const button = (name: string | RegExp) =>
  [...host.querySelectorAll('button')].find((each) =>
    typeof name === 'string'
      ? each.textContent?.trim() === name
      : name.test(each.textContent ?? ''),
  ) as HTMLButtonElement;
const click = (element: Element) =>
  react(async () => {
    (element as HTMLElement).click();
    await Promise.resolve();
  });
const key = (target: Element, init: KeyboardEventInit) =>
  react(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
    await Promise.resolve();
  });

it('answers a question where it was asked, with the keys Needs you has', async () => {
  await render(question);
  const card = host.querySelector('section.ask-card')!;
  expect(card.getAttribute('aria-label')).toBe('Question');
  expect(card.querySelector('.ask-wait')?.textContent).toBe('Waiting on you');
  expect(card.querySelector('.ask-q')?.textContent).toBe('Retry for 72 hours or 24?');
  // Its card in Needs you lends it the recommendation.
  expect(button(/72 hours/).querySelector('.badge')?.textContent).toBe('Recommended');
  expect(button(/Send/).disabled).toBe(true);
  // A letter picks while focus is in the card, and ⌘↵ sends to the thread that asked.
  const option = button(/24 hours/);
  await key(option, { key: 'b' });
  expect(option.getAttribute('aria-checked')).toBe('true');
  await key(option, { key: 'Enter', metaKey: true });
  expect(answer).toHaveBeenCalledWith(thread.id, question.id, {
    window: { selected: ['24 hours'], text: '', skipped: false },
  });
});

it('leaves keys pressed elsewhere alone, since a conversation has its own', async () => {
  await render(question);
  await key(document.body, { key: 'b' });
  expect(button(/24 hours/).getAttribute('aria-checked')).toBe('false');
});

it('opens the same ask in Needs you', async () => {
  await render(question);
  await click(button('Open in Needs you'));
  expect(currentPlace().route).toEqual({ page: 'needs', id: need.id });
});

it('allows or declines an approval in place, or allows its kind for the thread', async () => {
  await render(approval);
  expect(host.querySelector('section.ask-card')?.getAttribute('aria-label')).toBe('Asks to run');
  expect(host.textContent).toContain('npm install --save-dev typescript');
  await click(button('Allow once'));
  expect(approve).toHaveBeenLastCalledWith(thread.id, 'install-request', true, false);
  // Once sent it waits for the thread; the next ask has its own buttons.
  await render({ ...approval, id: 'install-2' });
  await click(button(`Always allow in ${thread.title}`));
  expect(approve).toHaveBeenLastCalledWith(thread.id, 'install-request', true, true);
});

it('shrinks to a line once answered', async () => {
  await render({ ...question, state: 'complete' });
  expect(host.querySelector('section.ask-card')).toBeNull();
  expect(host.querySelector('.asks')?.textContent).toContain('Answered');
  expect(host.querySelector('textarea')).toBeNull();
});
