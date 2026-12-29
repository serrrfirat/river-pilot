// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { Conversation } from '../src/next/conversation/Conversation';
import { resetLeftOffForTest } from '../src/next/data/leftOff';
import { appStore, transcripts } from '../src/next/data/store';
import type { Item, Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const VIEW = 600;
const ROW = 100;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let stored: Item[] = [];
const tops = new WeakMap<Element, number>();
const rows = (element: Element) => [...element.querySelectorAll('.me, .answer, .left-off')];
const heightOf = (element: Element) => Math.max(VIEW, rows(element).length * ROW);
const scroller = () => host.querySelector('.th-body')!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollTo = vi.fn();
  // jsdom lays nothing out: each message, and the line, takes one row of the scroller.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('th-body') ? VIEW : 0;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('th-body') ? heightOf(this) : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return tops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (
    this: Element,
    value: number,
  ) {
    tops.set(this, Math.max(0, Math.min(value, heightOf(this) - VIEW)));
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const body = this.closest('.th-body');
    const at = body && body !== this ? rows(body).indexOf(this) * ROW - body.scrollTop : 0;
    return { top: at, bottom: at + ROW } as DOMRect;
  });
  vi.mocked(invoke).mockImplementation(async (name: string, args?: unknown) =>
    name === 'transcript_page'
      ? {
          threadId: (args as { threadId: string }).threadId,
          items: stored,
          related: [],
          before: null,
        }
      : null,
  );
  localStorage.clear();
  resetLeftOffForTest();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let seq = 0;
const say = (id: string, text: string, minutesAgo: number, kind: Item['kind'] = 'assistant') =>
  ({
    id: `${id}-${++seq}`,
    threadId: id,
    kind,
    state: 'complete',
    text,
    seq,
    at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  }) as Item;

async function open(id: string) {
  const thread = {
    id,
    title: 'Search',
    cwd: '/w',
    status: 'idle',
    model: '',
    effort: '',
  } as Thread;
  appStore.set({ threads: [thread], items: [] });
  await act(async () => root.render(<Conversation key={id} thread={thread} speaker="worker" />));
  for (let turn = 0; turn < 4; turn++)
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
}
/** The host says that `id` has more to read. */
const heard = (id: string) =>
  act(async () => {
    transcripts.reread([id], true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
/** Goes to another thread and comes back to one with `more` said meanwhile. */
async function away(id: string, more: Item[]) {
  const before = stored;
  stored = [say('other', 'Elsewhere.', 60)];
  await open('other');
  stored = [...before, ...more];
  await heard(id);
  await open(id);
}
const line = () => host.querySelector('.left-off');

it('draws a line before the first thing said since the user left', async () => {
  stored = [say('a', 'Why is it slow?', 60, 'user'), say('a', 'Looking.', 59)];
  await open('a');
  // Never opened before: nothing to tell apart.
  expect(line()).toBeNull();
  await away('a', [say('a', 'It was the index.', 5), say('a', 'It is fast now.', 4)]);
  expect(line()?.textContent).toContain('New since');
  expect(line()?.nextElementSibling?.textContent).toContain('It was the index.');
  // It all fits, so the view keeps to the latest.
  expect(scroller().scrollTop).toBe(heightOf(scroller()) - VIEW);
});

it('opens at that line when more was said than fits', async () => {
  stored = Array.from({ length: 10 }, (_, at) => say('b', `Old ${at}.`, 60 - at));
  await open('b');
  await away(
    'b',
    Array.from({ length: 12 }, (_, at) => say('b', `New ${at}.`, 20 - at)),
  );
  expect(line()?.nextElementSibling?.textContent).toContain('New 0.');
  expect(line()!.getBoundingClientRect().top).toBe(16);
  expect(host.querySelector('.jump')?.className).toContain('is-on');
});

it('draws none when nothing was said, nor over what arrives while the user reads', async () => {
  stored = [say('c', 'Done.', 60)];
  await open('c');
  await away('c', []);
  expect(line()).toBeNull();
  await away('c', [say('c', 'Said later, as they watch.', -1)]);
  expect(line()).toBeNull();
  // Left again, it has been seen.
  await away('c', []);
  expect(line()).toBeNull();
});

it('draws it when the user comes back to the window after a while', async () => {
  stored = [say('d', 'Started.', 60)];
  await open('d');
  vi.useFakeTimers({ toFake: ['Date'] });
  await act(async () => void window.dispatchEvent(new Event('blur')));
  vi.setSystemTime(Date.now() + 120_000);
  stored = [...stored, say('d', 'Finished meanwhile.', 1)];
  await act(async () => void window.dispatchEvent(new Event('focus')));
  await heard('d');
  expect(line()?.nextElementSibling?.textContent).toContain('Finished meanwhile.');
  // A glance elsewhere is not leaving: the line stays where it was.
  await act(async () => void window.dispatchEvent(new Event('blur')));
  await act(async () => void window.dispatchEvent(new Event('focus')));
  expect(line()?.nextElementSibling?.textContent).toContain('Finished meanwhile.');
});

it('says how much arrived below while the user reads further up', async () => {
  stored = Array.from({ length: 8 }, (_, at) => say('far', `Update ${at}.`, 60 - at));
  await open('far');
  const body = host.querySelector('.th-body')!;
  const jump = () => host.querySelector('.jump')!;
  expect(jump().classList.contains('is-on')).toBe(false);
  await act(async () => {
    body.scrollTop = 0;
    body.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  expect(jump().textContent).toBe('Jump to the latest');
  stored = [...stored, say('far', 'One more.', 1), say('far', 'And another.', 0)];
  await heard('far');
  expect(jump().textContent).toBe('2 new messages');
});
