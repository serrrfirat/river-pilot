// @vitest-environment jsdom
import { act as react, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { act } from '../src/api';
import { DaemonCapabilities } from '../src/hooks';
import { LAB_REPOSITORY, memoryLab } from '../src/lab/fixtures/memory';
import type { HumanNeed } from '../src/NeedsYou';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { MemoryPage, scopeWords } from '../src/next/pages/MemoryPage';
import { NeedsPage } from '../src/next/pages/NeedsPage';
import type { Action, Config, MemoryOp, Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../src/api', () => ({
  backend: vi.fn(async () => null),
  act: vi.fn(),
  workflow: vi.fn(),
}));

const threads = [
  { id: 'profile', title: 'Profile the slow dashboard load' },
  { id: 'split', title: 'Split the search service' },
  { id: 'audit', title: 'Nightly dependency audit' },
  { id: 'notes', title: 'Draft the release notes' },
  { id: 'rename', title: 'Rename env vars to the RIVER_PILOT_ prefix' },
] as Thread[];
const EVERY = ['memory', 'memory_agent', 'memory_usage', 'memory_autonomy', 'memory_confirm'];

let root: Root;
let container: HTMLDivElement;
let lab: ReturnType<typeof memoryLab>;
/** The window's listeners, by event, so the lab's changes reach them as the daemon's do. */
let heard: Map<string, Set<() => void>>;
/** An op the test refuses, as the daemon would. */
let refuse: { op: MemoryOp['op']; words: string } | undefined;

const ops = () =>
  vi
    .mocked(act)
    .mock.calls.map(([action]) => action as { action: string; op?: MemoryOp })
    .filter((action) => action.action === 'memory' && action.op && action.op.op !== 'list')
    .map((action) => action.op!);
const changes = () => ops().filter((op) => !['usage', 'journal'].includes(op.op));
const configs = () =>
  vi
    .mocked(act)
    .mock.calls.map(([action]) => action as { action: string; patch?: unknown })
    .filter((action) => action.action === 'set_config')
    .map((action) => action.patch);
const button = (name: string | RegExp, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((each) =>
    typeof name === 'string'
      ? each.textContent === name ||
        each.getAttribute('aria-label') === name ||
        each.querySelector('.mi-t')?.textContent === name
      : name.test(each.textContent ?? ''),
  );
async function click(name: string | RegExp, within?: ParentNode) {
  const target = button(name, within);
  expect(target, String(name)).toBeDefined();
  await react(async () => target!.click());
}
/** Lets the lab answer and the window read memory again. */
const settle = () => react(async () => new Promise((done) => setTimeout(done, 0)));
async function typeInto(field: Element, value: string) {
  await react(async () => {
    const proto = Object.getPrototypeOf(field) as object;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(
      new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
  });
}
const list = () =>
  [...container.querySelectorAll('.mem-list .mg')].map((group) => [
    group.querySelector('.mg-t')?.textContent,
    [...group.querySelectorAll('.mi-t')].map((item) => item.textContent),
  ]);
const opened = () => container.querySelector('.md .mem-words')?.textContent;
const field = (label: string) => container.querySelector(`[aria-label="${label}"]`)!;

function config(enabled = true): Config {
  return {
    memory: { enabled, defaults: { consume: true, capture: true }, inference: { enabled: true } },
    memoryAgent: { autonomous: false },
  } as Config;
}

async function show(page: ReactNode, capabilities = EVERY) {
  await react(async () =>
    root.render(
      <DaemonCapabilities.Provider value={capabilities}>{page}</DaemonCapabilities.Provider>,
    ),
  );
  await settle();
  await settle();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.clear();
  refuse = undefined;
  heard = new Map();
  vi.mocked(listen).mockImplementation((async (event: string, handler: () => void) => {
    const set = heard.get(event) ?? new Set();
    set.add(handler);
    heard.set(event, set);
    return () => set.delete(handler);
  }) as never);
  lab = memoryLab(threads, () => heard.get('river-pilot-memory')?.forEach((handler) => handler()));
  vi.mocked(act)
    .mockReset()
    .mockImplementation(async (action: Action) => {
      const op = (action as { op?: MemoryOp }).op;
      if (refuse && op?.op === refuse.op) throw new Error(refuse.words);
      return lab.act({ action }) as never;
    });
  appStore.set({ threads, warps: [], needsHuman: [], config: config() });
  resetPlace();
  container = document.createElement('div');
  container.className = 'rp';
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('names where a memory applies in the user’s words', () => {
  expect(scopeWords('global', [])).toBe('Everywhere');
  expect(scopeWords(`repo:${LAB_REPOSITORY}`, [])).toBe('river-pilot-sandbox');
  expect(scopeWords('repo:git@example.com:acme/search.git', [])).toBe('search');
  expect(scopeWords('warp:w1', [{ id: 'w1', name: 'Payments' } as never])).toBe('Payments');
});

it('lists what waits first, then memories by folder, opens the first, and says when it learns next', async () => {
  await show(<MemoryPage />);
  expect(container.querySelector('.mem-h b')?.textContent).toBe('8 memories in use');
  expect(container.querySelector('.mem-h small')?.textContent).toMatch(
    /^Last learned .+ · next at /,
  );
  const groups = list();
  expect(groups[0]).toEqual(['Waiting for you', ['Release notes order']]);
  expect(groups[1]).toEqual(['Deploys', ['No search deploys during the rebuild']]);
  expect(groups.map(([name]) => name)).toContain('Testing · Flaky tests');
  // A waiting memory leaves its folder until it is decided.
  expect(groups.map(([name]) => name)).not.toContain('Writing');
  // The first memory as the list shows it is open.
  expect(opened()).toMatch(/^Release notes list user-facing changes first/);
  expect(container.querySelector('.mi.is-on .mi-t')?.textContent).toBe('Release notes order');
  expect(
    container.querySelector('.mi .pdot.is-wait')?.closest('.mi')?.querySelector('.mi-t')
      ?.textContent,
  ).toBe('Release notes order');
  // Under each name, where it applies and its kind.
  expect(
    [...container.querySelectorAll('.mi')]
      .find((item) => item.querySelector('.mi-t')?.textContent === 'Money is integer cents')
      ?.querySelector('.mi-s')?.textContent,
  ).toBe('payments-service · Rule');

  // The search finds a memory by its words, and says when none does.
  await typeInto(field('Find a memory'), 'forecast');
  expect(list()).toEqual([['Performance', ['Cold forecast cache']]]);
  await typeInto(field('Find a memory'), 'nothing like it');
  expect(container.querySelector('.mem-list .mem-none')?.textContent).toContain(
    'No memory mentions “nothing like it”.',
  );
  await click('Clear the search');
  expect(list()[0][0]).toBe('Waiting for you');
  // The retired one stays out of sight until asked for.
  expect(container.textContent).not.toContain('Run the dependency audit with npm audit.');
  await click('Show 1 retired');
  expect(container.textContent).toContain('Run the dependency audit with npm audit.');

  await click('Projects');
  expect(list().map(([name]) => name)).toEqual([
    'Waiting for you',
    'Everywhere',
    'payments-service',
    'river-pilot-sandbox',
    'search',
  ]);
});

it('keeps a waiting memory, which opens as yours, or declines it', async () => {
  await show(<MemoryPage />);
  await click('Release notes order');
  expect([...container.querySelectorAll('.md-top .md-st')].map((each) => each.textContent)).toEqual(
    ['Waiting for you', 'Learned'],
  );
  await click('Keep it');
  await settle();
  const [promote] = changes();
  expect(promote).toMatchObject({ op: 'promote', id: lab.proposal.id, revision: 1 });
  expect((promote as { request?: string }).request).toMatch(/^[0-9a-f-]{36}$/);
  expect([...container.querySelectorAll('.md-top .md-st')].map((each) => each.textContent)).toEqual(
    ['In use', 'You said'],
  );
  expect(list().map(([name]) => name)).not.toContain('Waiting for you');
  expect(container.querySelector('.mi .pdot')).toBeNull();
});

it('declines a waiting memory, and sends a card that asks about it to Needs you', async () => {
  appStore.set({
    needsHuman: [{ id: 'need-1', memory: lab.proposal.id, dismissed: false } as never],
  });
  await show(<MemoryPage />);
  await click('Release notes order');
  expect(button('Keep it')).toBeUndefined();
  await click('Decide in Needs you');
  expect(currentPlace().route).toEqual({ page: 'needs', id: 'need-1' });

  appStore.set({ needsHuman: [] });
  await settle();
  await click('Don’t keep it');
  await settle();
  expect(changes()).toEqual([{ op: 'invalidate', id: lab.proposal.id, revision: 1 }]);
  // Retired, it leaves the list; still open, it says so.
  expect(container.querySelector('.md-top .md-st:first-child')?.textContent).toBe('Retired');
  expect(list().flatMap(([, items]) => items)).not.toContain('Release notes order');
});

it('edits a memory’s words, reach and folder, and keeps a refusal in the form', async () => {
  await show(<MemoryPage />);
  await click('Tests never touch my database');
  await click('Edit');
  expect(document.activeElement).toBe(field('Memory words'));
  await typeInto(field('Memory words'), 'Never point a test at my real database.');
  await typeInto(field('Applies to'), `repo:${LAB_REPOSITORY}`);
  await typeInto(container.querySelector('input[placeholder="Topic/subtopic"]')!, 'Testing/Data');

  refuse = { op: 'edit', words: 'memory note lab-memory-1 is at revision 2, not 1; read it again' };
  await click('Save');
  await settle();
  expect(container.querySelector('.mem-form .set-err')?.textContent).toBe(
    'Couldn’t save it: memory note lab-memory-1 is at revision 2, not 1; read it again',
  );
  expect(field('Memory words')).toBeDefined();

  refuse = undefined;
  await click('Save');
  await settle();
  expect(changes().at(-1)).toEqual({
    op: 'edit',
    id: 'lab-memory-1',
    revision: 1,
    text: 'Never point a test at my real database.',
    scope: `repo:${LAB_REPOSITORY}`,
    kind: 'rule',
    path: 'Testing/Data',
    title: 'Tests never touch my database',
  });
  expect(opened()).toBe('Never point a test at my real database.');
  expect(list().map(([name]) => name)).toContain('Testing · Data');
});

it('remembers something new in the user’s words, once however often it is sent', async () => {
  await show(<MemoryPage />);
  await click('Remember something');
  expect(document.activeElement).toBe(field('What to remember'));
  expect((button('Remember') as HTMLButtonElement).disabled).toBe(true);
  // Every place a memory can apply: everywhere and the repositories memories name.
  expect(
    [...field('Applies to').querySelectorAll('option')].map((each) => each.textContent),
  ).toEqual(['Everywhere', 'river-pilot-sandbox', 'payments-service', 'search']);
  await typeInto(field('What to remember'), '  Ask before touching the payments ledger.  ');
  await typeInto(field('Applies to'), 'repo:/Users/dev/Code/payments-service/.git');
  await click('Remember');
  await settle();
  expect(changes()).toEqual([
    {
      op: 'approve',
      request: expect.stringMatching(/^[0-9a-f-]{36}$/),
      text: 'Ask before touching the payments ledger.',
      scope: 'repo:/Users/dev/Code/payments-service/.git',
      kind: 'rule',
    },
  ]);
  expect(opened()).toBe('Ask before touching the payments ledger.');
  expect(container.querySelector('.md-dl')?.textContent).toContain('Applies topayments-service');

  // Escape leaves a draft without remembering it.
  await click('Remember something');
  await react(async () =>
    field('What to remember').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(container.querySelector('.mem-form')).toBeNull();
});

it('purges a memory with the ones it replaced, after asking in place', async () => {
  await show(<MemoryPage />);
  await click('Release notes order');
  await click('Keep it');
  await settle();
  const kept = container.querySelector('.mi.is-on .mi-t')?.textContent;
  expect(kept).toBe('Release notes order');
  await click('Purge…');
  expect(container.querySelector('.md-ask')?.textContent).toContain(
    'It takes the memory it replaced or that replaced it too: “Release notes order”.',
  );
  expect(document.activeElement?.textContent).toBe('Cancel');
  await click('Cancel');
  expect(container.querySelector('.md-ask')).toBeNull();
  await click('Purge…');
  await click('Purge');
  await settle();
  const purge = changes().at(-1) as Extract<MemoryOp, { op: 'purge' }>;
  expect(purge).toEqual({ op: 'purge', id: 'lab-memory-11', also: [lab.proposal.id] });
  expect(lab.notes().some((note) => note.text.startsWith('Release notes'))).toBe(false);
  expect(opened()).toMatch(/^Search index rebuilds/);
});

it('shows the timeline of who changed what, and takes back the memory agent’s own change', async () => {
  await show(<MemoryPage />);
  await click('Timeline');
  await settle();
  const rows = () =>
    [...container.querySelectorAll('.tl li')].map((row) => row.querySelector('span')?.textContent);
  expect(rows()[0]).toBe('Draft the release notes proposed');
  expect(rows()).toContain('Memory retired · this repository uses pnpm');
  expect(rows()).toContain('You remembered');
  expect(container.querySelectorAll('.tl .btn')).toHaveLength(2);
  const retired = [...container.querySelectorAll('.tl li')].find((row) =>
    row.textContent?.includes('this repository uses pnpm'),
  )!;
  await click('Take back', retired);
  await settle();
  expect(changes().at(-1)).toEqual({ op: 'revert', entry: expect.any(String) });
  expect(container.querySelectorAll('.tl .btn')).toHaveLength(1);
  expect(rows()[0]).toBe('You changed · took back Memory’s change');
  // Its memory is in use again.
  await click('Run the dependency audit with npm audit.');
  expect(container.querySelector('.md-top .md-st:first-child')?.textContent).toBe('In use');
});

it('turns memory on, and says how it learns with the switches Settings has', async () => {
  appStore.set({ config: config(false) });
  await show(<MemoryPage />);
  expect(container.querySelector('.mem-off')?.textContent).toContain('Memory is off.');
  await click('Turn Memory on');
  expect(configs()).toEqual([{ memory: { enabled: true } }]);
  expect(container.querySelector('.mem-off')).toBeNull();

  await click('How it learns');
  const sheet = document.querySelector('.sheet')!;
  const switches = [...sheet.querySelectorAll('[role="switch"]')];
  expect(switches.map((each) => each.getAttribute('aria-label'))).toEqual([
    'Memory',
    'Learn from conversations',
    'Let Memory decide',
  ]);
  await react(async () => (switches[2] as HTMLElement).click());
  expect(configs().at(-1)).toEqual({ memoryAgent: { autonomous: true } });
  await click('Done', sheet);
  expect(document.querySelector('.sheet')).toBeNull();
});

it('leaves out folders, timeline and Let Memory decide for a daemon without the memory agent', async () => {
  await show(<MemoryPage />, ['memory']);
  expect(button('Timeline')).toBeUndefined();
  expect(list()[1][0]).toBe('Everywhere');
  expect(container.querySelector('.md-dl')?.textContent).not.toContain('Folder');
  await click('How it learns');
  expect(document.querySelectorAll('.sheet [role="switch"]')).toHaveLength(2);
});

it('asks about a proposed memory in Needs you with its words as memory holds them', async () => {
  const need = {
    id: `memory:${lab.proposal.id}`,
    kind: 'decision',
    declaredKind: 'action',
    dismissed: false,
    version: '1',
    title: `Confirm proposed memory ${lab.proposal.id}`,
    url: 'thread:notes',
    threadId: 'notes',
    threadTitle: 'Draft the release notes',
    memory: lab.proposal.id,
    since: new Date().toISOString(),
    body: 'This thread’s agent proposes a memory. **Confirm** makes it a directive.',
  } as HumanNeed;
  await show(<NeedsPage needs={[need]} projects={[]} />);
  expect(container.querySelector('.nd b')?.textContent).toBe('Keep: Release notes order');
  expect(container.querySelector('.dec-q')?.textContent).toBe('Keep this memory for every thread?');
  expect(container.querySelector('.dec .mem-words')?.textContent).toBe(
    'Release notes list user-facing changes first, each linked to its pull request.',
  );
  expect(container.querySelector('.dec .mem-meta')?.textContent).toBe(
    'Applies to EverywhereKind PreferenceProposed by Draft the release notes',
  );
  // The card's own words, written when it was proposed, give way to memory as it stands.
  expect(container.textContent).not.toContain('**Confirm**');
  expect(container.textContent).not.toContain('makes it a directive');

  await click('See it in Memory');
  expect(currentPlace().route).toEqual({ page: 'chief', tab: 'memory', memory: lab.proposal.id });
  await click(/^Keep it/);
  await settle();
  expect(changes()).toEqual([
    {
      op: 'promote',
      id: lab.proposal.id,
      revision: 1,
      request: expect.stringMatching(/^[0-9a-f-]{36}$/),
    },
  ]);
});

it('opens the memory a link names, also once the tab is open on the timeline', async () => {
  await show(<MemoryPage memory={lab.proposal.id} />);
  expect(opened()).toMatch(/^Release notes list/);
  await click('Timeline');
  await show(<MemoryPage memory="lab-memory-2" />);
  expect(container.querySelector('.tl')).toBeNull();
  expect(opened()).toMatch(/^Keep pull requests under 400/);
});
