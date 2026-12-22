// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { Conversation, type Speaker } from '../src/next/conversation/Conversation';
import { DaemonCapabilities } from '../src/hooks';
import { appStore } from '../src/next/data/store';
import type { Item, Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const PAGE = 100;
const VIEW = 600;
/** What one message takes on screen; work in the lite view takes nothing. */
const ROW = 90;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let stored: Item[] = [];
let reads: (number | undefined)[] = [];
let failing = false;
/** The host's `turns` rows, and what holds its pages of items back. */
let turns: { key: string; entries: unknown[] }[] | undefined;
let pulls: (number | undefined)[] = [];
let gate: Promise<void> | undefined;
const tops = new WeakMap<Element, number>();

const isScroller = (element: Element) => element.classList.contains('th-body');
const heightOf = (element: Element) =>
  Math.max(VIEW, element.querySelectorAll('.me, .answer, .say').length * ROW);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollTo = vi.fn();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // jsdom lays nothing out: the scroller is as tall as the messages it shows.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return isScroller(this) ? VIEW : 0;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return isScroller(this) ? heightOf(this) : 0;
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
  reads = [];
  failing = false;
  turns = undefined;
  pulls = [];
  gate = undefined;
  vi.mocked(invoke).mockImplementation(async (name: string, args?: unknown) => {
    if (name === 'pull' && turns) {
      const { before } = (args as { args: { before?: number } }).args;
      pulls.push(before);
      const older = turns.filter(({ key }) => before === undefined || JSON.parse(key)[1] < before);
      const row = older.at(-1);
      return {
        entries: row
          ? [{ seq: 1, tbl: 'turns', key: row.key, row: { body: { entries: row.entries } } }]
          : [],
        before: older.length > 1 ? JSON.parse(row!.key)[1] : null,
      };
    }
    if (name !== 'transcript_page') return null;
    await gate;
    const { threadId, before } = args as { threadId: string; before?: number };
    reads.push(before);
    if (failing && before !== undefined) throw new Error('link dropped');
    const upTo = stored.filter((item) => before == null || item.seq! < before);
    const items = upTo.slice(-PAGE);
    return {
      threadId,
      items,
      related: [],
      before: upTo.length > items.length ? items[0].seq! : null,
    };
  });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  localStorage.clear();
});

const at = '2026-12-22T09:00:00.000Z';
function history(id: string, parts: (Partial<Item> & Pick<Item, 'kind'>)[]) {
  stored = parts.map((part, index) => ({
    id: `${id}-${index}`,
    threadId: id,
    state: 'complete',
    text: '',
    at,
    seq: index + 1,
    ...part,
  }));
}
const steps = (count: number) =>
  Array.from({ length: count }, () => ({
    kind: 'tool' as const,
    tool: { name: 'bash', arguments: { command: 'ls' }, output: '' },
  }));

async function open(id: string, speaker: Speaker) {
  const thread = {
    id,
    title: 'Security gate',
    cwd: '/home/dev/Projects/web',
    status: 'running',
    model: '',
    effort: '',
    placement: 'active',
    reportsTo: 'chief',
  } as Thread;
  appStore.set({ threads: [thread], items: [] });
  await act(async () => {
    root.render(
      <DaemonCapabilities value={turns ? ['pull'] : []}>
        <Conversation thread={thread} speaker={speaker} />
      </DaemonCapabilities>,
    );
  });
  await settle();
}

/** Until no page is asked for any more: each one lands, shows, and may ask for the next. */
async function settle() {
  let seen = -1;
  while (seen !== reads.length) {
    seen = reads.length;
    for (let turn = 0; turn < 3; turn++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
  }
}

it.each<Speaker>(['worker', 'captain', 'chief'])(
  'shows what was said before a long stretch of work (%s)',
  async (speaker) => {
    const id = `long-${speaker}`;
    history(id, [
      { kind: 'user', text: 'Add the security gate.' },
      { kind: 'assistant', text: 'I will start with the audit.' },
      ...steps(350),
    ]);
    await open(id, speaker);
    expect(host.textContent).toContain('Add the security gate.');
    expect(host.textContent).toContain('I will start with the audit.');
    expect(reads).toHaveLength(4);
  },
);

it('loads no more than fills the view', async () => {
  history(
    'chatty',
    Array.from({ length: 500 }, (_, index) => ({
      kind: index % 2 ? ('assistant' as const) : ('user' as const),
      text: `Message ${index}`,
    })),
  );
  await open('chatty', 'worker');
  expect(reads).toEqual([undefined]);
  expect(host.textContent).toContain('Message 499');
});

it('keeps the place the user reads when earlier messages land above', async () => {
  history(
    'scrolled',
    Array.from({ length: 200 }, (_, index) => ({ kind: 'user' as const, text: `Note ${index}` })),
  );
  await open('scrolled', 'worker');
  const scroller = host.querySelector('.th-body')!;
  await act(async () => {
    scroller.scrollTop = 200;
    scroller.dispatchEvent(new Event('scroll'));
  });
  expect(reads).toHaveLength(2);
  expect(scroller.scrollTop).toBe(200 + PAGE * ROW);
});

it('offers to try again when earlier messages do not load, and stops asking on its own', async () => {
  history('dropped', [{ kind: 'user', text: 'Add the security gate.' }, ...steps(150)]);
  failing = true;
  await open('dropped', 'worker');
  expect(reads).toHaveLength(2);
  expect(host.textContent).toContain('Earlier messages didn’t load.');
  expect(host.textContent).not.toContain('link dropped');
  failing = false;
  const again = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
  await act(async () => again.click());
  await settle();
  expect(host.textContent).toContain('Add the security gate.');
  expect(host.textContent).not.toContain('didn’t load');
});

const copies = () =>
  [...host.querySelectorAll('[aria-label="Copy"]')].filter((each) => !each.closest('.bar-brief'));

it('shows what was said at once, in brief, and whole once the steps load', async () => {
  const whole = `Add the security gate. ${'Every release must pass it. '.repeat(60)}To the end.`;
  history('remote', [
    { kind: 'user', text: whole },
    { kind: 'assistant', text: 'I will start with the audit.' },
    ...steps(350),
  ]);
  const [asked, said] = stored;
  turns = [
    {
      key: '["remote",1]',
      entries: [{ ...asked, text: whole.slice(0, 1024), textBytes: whole.length }, said],
    },
    { key: '["remote",3]', entries: [{ kind: 'work', id: 'w', seq: 3, through: 352 }] },
  ];
  let open_ = () => {};
  gate = new Promise((resolve) => (open_ = resolve));
  await open('remote', 'worker');
  // Not one page of steps has come over the link yet.
  expect(host.textContent).toContain('Add the security gate.');
  expect(host.textContent).toContain('I will start with the audit.');
  expect(host.textContent).not.toContain('To the end.');
  expect(copies()).toHaveLength(0);
  expect(pulls).toEqual([undefined, 3]);

  open_();
  await settle();
  expect(host.textContent).toContain('To the end.');
  expect(host.textContent?.split('I will start with the audit.')).toHaveLength(2);
  expect(copies()).not.toHaveLength(0);
});
