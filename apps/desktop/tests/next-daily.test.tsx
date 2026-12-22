// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { act, backend } from '../src/api';
import { shiftDate, shortDay } from '../src/dailyOutline';
import { dailyLab } from '../src/lab/fixtures/daily';
import { currentPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { DailyPage, useDailyUnread } from '../src/next/pages/DailyPage';
import type { Action, DailyOp, Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ backend: vi.fn(), act: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/clipboard', () => ({ copyText: vi.fn(async () => {}) }));

const threads = [
  { id: 'profile', title: 'Profile the slow dashboard load' },
  { id: 'split', title: 'Split the search service' },
  { id: 'audit', title: 'Nightly dependency audit' },
] as Thread[];

let root: Root;
let container: HTMLDivElement;
let lab: ReturnType<typeof dailyLab>;
/** A read the test refuses, by method. */
let refuse: string | undefined;

const ops = () =>
  vi
    .mocked(act)
    .mock.calls.map(([action]) => (action as { op?: DailyOp }).op)
    .filter((op): op is DailyOp => !!op);
const reads = () =>
  vi
    .mocked(backend)
    .mock.calls.filter(([method]) => method === 'daily')
    .map(([, params]) => params);
const items = () =>
  [...container.querySelectorAll<HTMLElement>('ul.daily > li.dl:not(.is-new)')].map((row) => ({
    text: row.querySelector('.dl-t')?.textContent ?? '',
    depth: Number(row.style.getPropertyValue('--depth')),
    by: row.querySelector('.dl-by')?.textContent,
    checked: row.querySelector('.ck')?.getAttribute('aria-checked') === 'true',
  }));
const row = (text: string) =>
  [...container.querySelectorAll<HTMLElement>('ul.daily > li.dl')].find(
    (each) => each.querySelector('.dl-t')?.textContent === text,
  )!;
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find(
    (each) => each.textContent === name || each.getAttribute('aria-label') === name,
  );
async function click(name: string, within?: ParentNode) {
  const target = button(name, within);
  expect(target, name).toBeDefined();
  await react(async () => target!.click());
}
/** Lets queued writes reach the lab's Daily, one round trip each. */
const settle = () => react(async () => new Promise((done) => setTimeout(done, 0)));
async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await react(async () => {
    const proto = Object.getPrototypeOf(field) as object;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function press(field: Element, key: string, init: KeyboardEventInit = {}) {
  await react(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
  });
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom lays nothing out: a frame runs at once.
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(run, 0));
  localStorage.clear();
  refuse = undefined;
  lab = dailyLab(threads);
  vi.mocked(backend)
    .mockReset()
    .mockImplementation(async (method: string, params: object) => {
      if (method === refuse) throw new Error('the daemon is restarting');
      const answer = (lab.backend as Record<string, (input: object) => unknown>)[method];
      return answer ? answer(params) : null;
    });
  vi.mocked(act)
    .mockReset()
    .mockImplementation(async (action: Action) => lab.act({ action }) as never);
  appStore.set({ threads });
  container = document.createElement('div');
  container.className = 'rp';
  document.body.append(container);
  root = createRoot(container);
  await react(async () => root.render(<DailyPage />));
  await settle();
});

afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shows today’s page as an outline: who wrote each item, what is ticked, nested and carried', async () => {
  expect(container.querySelector('h2')?.textContent).toMatch(/\w+day, /);
  expect(container.textContent).toContain('One page for today.');
  const shown = items();
  expect(shown[0]).toEqual({
    text: 'Merge the OAuth device flow once the review is in',
    depth: 0,
    by: 'You',
    checked: false,
  });
  expect(shown.find((each) => each.text.startsWith('Search split'))).toMatchObject({
    by: 'Split the search service',
    checked: true,
  });
  expect(shown.find((each) => each.text === 'Ship the cache behind a flag')?.depth).toBe(1);
  // Carried over from the day before, with that day one click away.
  expect(row('Write the release notes for 1.4').querySelector('.dl-chip')?.textContent).toBe(
    new Date(`${shiftDate(lab.top()[0].date, -1)}T12:00`).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    }),
  );
});

/** The rows with a dot: new since the user last looked. */
const fresh = () =>
  [...container.querySelectorAll<HTMLElement>('ul.daily > li.dl')]
    .filter((each) => each.querySelector('.udot'))
    .map((each) => each.querySelector('.dl-t')?.textContent ?? '');
/** The window goes out of view, or comes back. */
async function look(visible: boolean) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visible ? 'visible' : 'hidden');
  await react(async () => document.dispatchEvent(new Event('visibilitychange')));
  await settle();
}
const unreadButton = () => container.querySelector('.day-unread')?.textContent;
/** What the daemon says once the page asks again. */
const changed = async () => {
  const told = vi.mocked(listen).mock.calls.filter(([event]) => event === 'river-pilot-daily');
  await react(async () => told.forEach(([, hear]) => hear({} as never)));
  await settle();
};

it('reads the day by showing it: the count clears at once, and new items keep a dot until you look away', async () => {
  const today = lab.top()[0].date;
  const dashboard = 'Dashboard load: 3.1 s → 1.4 s with the forecast query cached';
  // An item and its page were new; both are seen with the day, in one write.
  expect(ops()).toEqual([{ op: 'seen', date: today }]);
  expect(unreadButton()).toBeUndefined();
  expect(fresh()).toEqual([dashboard]);
  expect(container.querySelector('.dl-chip.is-page')?.classList.contains('is-unread')).toBe(true);
  await changed();
  expect(ops()).toHaveLength(1);
  expect(fresh()).toEqual([dashboard]);

  // What a thread adds while the day is in view is read as it lands, with a dot of its own.
  const release = lab.top().find((each) => each.text === 'Write the release notes for 1.4')!;
  release.unread = true;
  await changed();
  expect(ops()).toHaveLength(2);
  expect(fresh()).toHaveLength(2);
  expect(unreadButton()).toBeUndefined();

  // Out of view, nothing is read; back in view, only what came meanwhile is new.
  await look(false);
  release.unread = true;
  await changed();
  expect(ops()).toHaveLength(2);
  expect(unreadButton()).toBe('1 unread');
  await look(true);
  expect(ops()).toHaveLength(3);
  expect(unreadButton()).toBeUndefined();
  expect(fresh()).toEqual(['Write the release notes for 1.4']);

  // Another day and back: all of it was seen.
  await click('Previous day');
  await settle();
  await click('Today');
  await settle();
  expect(fresh()).toEqual([]);
});

it('leaves ticked items out of what is new, and says which day still has something', async () => {
  const [first, second] = lab.top(shiftDate(lab.top()[0].date, -1));
  // One ticked by its thread, one still open, both on the day before.
  Object.assign(first, { unread: true, checked: true });
  Object.assign(second, { unread: true, checked: false, carriedTo: undefined });
  await changed();
  expect(unreadButton()).toBe(`1 unread on ${shortDay(second.date)}`);
  await react(async () => container.querySelector<HTMLElement>('.day-unread')!.click());
  await settle();
  expect(container.textContent).toContain('An earlier day.');
  expect(fresh()).toEqual([second.text]);
  expect(unreadButton()).toBeUndefined();
  // Ticking it takes its dot with it.
  await react(async () => row(second.text).querySelector<HTMLElement>('.ck')!.click());
  await settle();
  expect(fresh()).toEqual([]);
});

it('stops asking when the daemon refuses, instead of asking again on every read', async () => {
  await react(async () => root.unmount());
  lab = dailyLab(threads);
  vi.mocked(act)
    .mockReset()
    .mockImplementation(async () => {
      throw new Error('unknown field `date`');
    });
  root = createRoot(container);
  await react(async () => root.render(<DailyPage />));
  await settle();
  await changed();
  await changed();
  expect(ops()).toHaveLength(1);
});

it('clears the Chief’s Daily tab with the page, and keeps it clear after', async () => {
  await react(async () => root.unmount());
  lab = dailyLab(threads);
  const badge = () => container.querySelector('.count')?.textContent;
  function Tab({ open }: { open: boolean }) {
    const [unread, setUnread] = useDailyUnread(open);
    return (
      <>
        <b className="count">{unread}</b>
        {open && <DailyPage onUnread={setUnread} />}
      </>
    );
  }
  root = createRoot(container);
  await react(async () => root.render(<Tab open={false} />));
  await settle();
  expect(badge()).toBe('2');
  await react(async () => root.render(<Tab open />));
  await settle();
  expect(badge()).toBe('0');
  await react(async () => root.render(<Tab open={false} />));
  await settle();
  expect(badge()).toBe('0');
});

it('ticks any item, and edits one in place: Enter splits it, Tab nests the new one', async () => {
  await react(async () =>
    row('Decide whether the flaky checkout e2e gets quarantined')
      .querySelector<HTMLElement>('.ck')!
      .click(),
  );
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'check', checked: true });

  const first = row('Merge the OAuth device flow once the review is in');
  await react(async () => first.querySelector<HTMLElement>('.dl-t')!.click());
  const area = container.querySelector<HTMLTextAreaElement>('textarea.dl-edit')!;
  expect(document.activeElement).toBe(area);
  await typeInto(area, 'Merge the OAuth device flow today');
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'edit', text: 'Merge the OAuth device flow today' });

  area.setSelectionRange(area.value.length, area.value.length);
  await press(area, 'Enter');
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'insert', text: '' });
  const added = container.querySelector<HTMLTextAreaElement>('textarea.dl-edit')!;
  await typeInto(added, 'Ask Sam about the code expiry');
  await press(added, 'Tab');
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'move' });
  expect(items()[1]).toMatchObject({ text: 'Ask Sam about the code expiry', depth: 1 });
  expect(lab.top()[0].text).toBe('Merge the OAuth device flow today');
});

it('adds an item at the end from the last row, and deletes one from its menu', async () => {
  const field = container.querySelector<HTMLInputElement>('input[aria-label="Add an item"]')!;
  await typeInto(field, 'Book the venue');
  await press(field, 'Enter');
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'insert', text: 'Book the venue' });
  expect(items().at(-1)?.text).toBe('Book the venue');
  expect(field.value).toBe('');

  await click('More for Book the venue');
  await click('Delete');
  await settle();
  expect(ops().at(-1)).toMatchObject({ op: 'delete' });
  expect(items().some((each) => each.text === 'Book the venue')).toBe(false);
});

it('opens an item’s page with its results, marks it seen, and takes a note', async () => {
  await click('Open the page Dashboard load, 2 results');
  await settle();
  expect(reads().at(-1)).toEqual({ page: 'lab-page-dashboard' });
  expect(container.querySelector('h2')?.textContent).toBe('Dashboard load');
  expect(container.textContent).toContain('The forecast query runs twice per load');
  expect(container.textContent).toContain('dashboard-profile.json');
  // Showing the day read its pages' marks too; there is nothing left to say here.
  expect(ops()).toEqual([{ op: 'seen', date: lab.top()[0].date }]);

  const note = container.querySelector<HTMLInputElement>('input[aria-label="Add a note"]')!;
  await typeInto(note, 'Heap stays flat with the cache on');
  await react(async () => note.form!.requestSubmit());
  await settle();
  expect(ops().at(-1)).toEqual({
    op: 'result',
    page: 'lab-page-dashboard',
    text: 'Heap stays flat with the cache on',
  });

  // Back to the day, at the item the page belongs to.
  await react(async () => container.querySelector<HTMLElement>('.sp-top > .btn')!.click());
  await settle();
  expect(row('Dashboard load: 3.1 s → 1.4 s with the forecast query cached').className).toContain(
    'is-hi',
  );
});

it('moves between days, and back to today', async () => {
  const today = lab.top()[0].date;
  await click('Previous day');
  await settle();
  expect(reads().at(-1)).toEqual({ date: shiftDate(today, -1) });
  expect(container.textContent).toContain('An earlier day.');
  expect(items().map((each) => each.text)).toEqual([
    'Answer the checkout e2e question',
    'Write the release notes for 1.4',
    'Nightly audit: nothing new',
  ]);
  await click('Today');
  await settle();
  expect(container.textContent).toContain('One page for today.');
});

it('says when Daily can’t be read, and reads it again on Try again', async () => {
  await react(async () => root.unmount());
  refuse = 'daily';
  root = createRoot(container);
  await react(async () => root.render(<DailyPage />));
  await settle();
  expect(container.textContent).toContain('Couldn’t read Daily just now.');
  expect(container.textContent).not.toContain('restarting');
  refuse = undefined;
  await click('Try again');
  await settle();
  expect(container.textContent).toContain('One page for today.');
});

it('heads the day with the Chief’s inbox, and says so while the Chief writes it', async () => {
  const chief = { id: 'chief', title: 'Chief of Staff', delegate: true, placement: 'active' };
  const mount = async (inbox: 'written' | 'writing', status: Thread['status']) => {
    const all = [...threads, { ...chief, status } as Thread];
    lab = dailyLab(all, { inbox });
    appStore.set({ threads: all });
    await react(async () => root.unmount());
    root = createRoot(container);
    await react(async () => root.render(<DailyPage />));
    await settle();
  };

  await mount('written', 'idle');
  expect(container.textContent).toContain('The Chief starts it each morning');
  const shown = items();
  expect(shown[0]).toMatchObject({
    text: '3 things to do today',
    depth: 0,
    by: 'Chief of Staff',
  });
  expect(row('3 things to do today').classList.contains('is-inbox')).toBe(true);
  const under = shown.slice(1, 4);
  expect(under.map((each) => each.depth)).toEqual([1, 1, 1]);
  // Its writer is named once, on the inbox, not on each line under it.
  expect(under.map((each) => each.by)).toEqual([undefined, undefined, undefined]);
  expect(under[2]?.checked).toBe(true);
  // A little space sets the inbox apart from the rest of the day.
  expect(container.querySelectorAll('.dl.is-end')).toHaveLength(1);
  expect(container.querySelector('.dl.is-end')?.textContent).toContain('Look over');
  expect(shown[4]).toMatchObject({ depth: 0, by: 'You' });
  expect(container.querySelector('.dl-wait')).toBeNull();

  // Put there and not written yet: a line says the Chief is reading for it.
  await mount('writing', 'running');
  expect(items()[0]?.text).toBe('This morning’s inbox');
  expect(container.querySelector('.dl-wait')?.textContent).toBe(
    'Reading your threads and connectors',
  );
  expect(container.querySelector('.dl-wait')?.getAttribute('role')).toBe('status');
  await mount('writing', 'idle');
  expect(container.querySelector('.dl-wait')).toBeNull();
});

it('opens a thread’s item to what it is about, and keeps your own a click away from editing', async () => {
  const split = () =>
    row('Search split: the index builder is out; the query parser waits on review');
  await react(async () => split().querySelector<HTMLElement>('.dl-t')!.click());
  await settle();
  const card = () => container.querySelector<HTMLElement>('.ic-row');
  expect(split().nextElementSibling).toBe(card());
  expect(card()?.textContent).toContain('Search is moving into its own service.');
  expect(container.querySelector('textarea.dl-edit')).toBeNull();
  // Its words are on the card, so no chip repeats the page; its menu edits it.
  expect(split().querySelector('.dl-chip')).toBeNull();
  expect(button('Edit', split())).toBeUndefined();
  await react(async () => split().querySelector<HTMLElement>('.dl-mn button')!.click());
  expect(button('Edit', split())).toBeDefined();
  await click('Edit', split());
  expect(container.querySelector('textarea.dl-edit')).not.toBeNull();

  // One at a time, and closed by its arrow. Your own opens from the arrow only.
  const own = 'Merge the OAuth device flow once the review is in';
  await click(`Open ${own}`);
  await settle();
  expect(container.querySelectorAll('.ic-row')).toHaveLength(1);
  expect(card()?.textContent).toContain('Nothing more is written about this yet.');
  await click(`Close ${own}`);
  expect(card()).toBeNull();
  await react(async () => row(own).querySelector<HTMLElement>('.dl-t')!.click());
  expect(card()).toBeNull();
  expect(container.querySelector<HTMLTextAreaElement>('textarea.dl-edit')?.value).toBe(own);
});

it('says in one line how much waits in Needs you, and opens it', async () => {
  expect(container.querySelector('.dl-needs')).toBeNull();
  await react(async () =>
    appStore.set({ notices: [{ id: 'disk', title: 'Disk almost full', text: '' }] }),
  );
  await click('1 thing waits in Needs you');
  expect(currentPlace().route).toEqual({ page: 'needs' });
  await react(async () => appStore.set({ notices: [] }));
});
