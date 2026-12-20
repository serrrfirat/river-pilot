// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { Conversation, workOwners } from '../src/next/conversation/Conversation';
import { gerund, nowWords, thoughtHeading } from '../src/next/conversation/working';
import { appStore } from '../src/next/data/store';
import { chooseWorkView, workView } from '../src/next/data/workView';
import { SettingsPanel } from '../src/next/settings/SettingsPanel';
import type { Item, Thread } from '../src/types';
import type { WorkRun } from '../src/WorkBlock';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.0.0') }));
vi.mock('../src/hosts', async (original) => ({
  ...(await original<typeof import('../src/hosts')>()),
  useHosts: () => ({ hosts: [] }),
}));

const AT = '2026-12-20T09:00:00.000Z';
const later = (seconds: number) => new Date(Date.parse(AT) + seconds * 1000).toISOString();

const thread = (id: string, status: Thread['status']) =>
  ({
    id,
    title: 'Fix the retries',
    cwd: '/home/dev/Projects/web',
    status,
    model: '',
    effort: '',
    placement: 'active',
  }) as Thread;

const asked = (threadId: string): Item => ({
  id: `${threadId}-asked`,
  threadId,
  kind: 'user',
  state: 'complete',
  text: 'Why do the retries stop after a day?',
  at: AT,
});
const thought = (threadId: string, text: string, state: Item['state'] = 'complete'): Item => ({
  id: `${threadId}-thought-${text.length}`,
  threadId,
  kind: 'reasoning',
  state,
  text,
  at: later(1),
  doneAt: state === 'complete' ? later(4) : undefined,
});
const command = (
  threadId: string,
  description: string,
  state: Item['state'] = 'complete',
  name = 'bash',
): Item => ({
  id: `${threadId}-${name}-${description}`,
  threadId,
  kind: 'tool',
  state,
  text: '',
  at: later(5),
  doneAt: state === 'complete' ? later(9) : undefined,
  tool: {
    name,
    arguments: { command: 'npm test -- retries', description },
    output: state === 'complete' ? '9 passing' : '',
  },
});
const answered = (threadId: string): Item => ({
  id: `${threadId}-answer`,
  threadId,
  kind: 'assistant',
  state: 'complete',
  text: 'The retry window is 24 hours; I made it 72.',
  at: later(10),
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let transcript: Record<string, Item[]> = {};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollTo = vi.fn();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  transcript = {};
  vi.mocked(invoke).mockImplementation(async (name: string, args?: unknown) => {
    if (name === 'transcript_page') {
      const { threadId } = args as { threadId: string };
      return { threadId, items: transcript[threadId] ?? [], related: [], before: null };
    }
    return null;
  });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  chooseWorkView('lite');
  localStorage.clear();
});

async function open(each: Thread, items: Item[]) {
  transcript[each.id] = items;
  appStore.set({ threads: [each], items: [] });
  await act(async () => {
    root.render(<Conversation thread={each} speaker="worker" />);
  });
}

const folds = () => [...host.querySelectorAll('.wf:not(.is-status) .wf-h')];

it('says an instruction as what is happening', () => {
  expect(gerund('Run the core tests around listing')).toBe('Running the core tests around listing');
  expect(gerund('Verify CPU load after stopping the VM')).toBe(
    'Verifying CPU load after stopping the VM',
  );
  expect(gerund('Create local fix worktree')).toBe('Creating local fix worktree');
  expect(gerund('Commit the change')).toBe('Committing the change');
  expect(gerund('Open the page')).toBe('Opening the page');
  expect(gerund('Lists files')).toBe('Listing files');
  expect(gerund('Fixes the bug')).toBe('Fixing the bug');
  expect(gerund('Smoke test Boston CLI')).toBe('Smoke testing Boston CLI');
  expect(gerund('Git status')).toBe('Running git status');
  expect(gerund('Running tests')).toBe('Running tests');
  expect(gerund('NOAA fetch')).toBe('NOAA fetch');
});

it('reads the heading a model gave its thought, the latest of several', () => {
  expect(thoughtHeading('**Planning worktree and bug fix**\n\nI need to look first.')).toBe(
    'Planning worktree and bug fix',
  );
  expect(thoughtHeading('**Reading the logs**\n\nx\n\n**Checking the window**\n\ny')).toBe(
    'Checking the window',
  );
  expect(thoughtHeading('The user wants **this** done.')).toBe('');
});

it('says what the newest step that says anything is about', () => {
  const id = 'words';
  // A command for its own notes says nothing about the work: the thought before it speaks.
  const notes: Item = { ...command(id, '', 'running', 'scratchpad'), id: 'notes' };
  expect(nowWords([thought(id, '**Planning the retry window**\n\nx'), notes], {})).toBe(
    'Planning the retry window',
  );
  // A command with no description says less than the thought before it.
  expect(
    nowWords([thought(id, '**Checking the logs**\n\nx'), command(id, '', 'running')], {}),
  ).toBe('Checking the logs');
  expect(nowWords([command(id, '', 'running')], {})).toBe('Running a command');
  expect(
    nowWords([thought(id, '**Checking**'), command(id, 'Run the retry tests', 'running')], {}),
  ).toBe('Running the retry tests');
  const read: Item = {
    ...command(id, '', 'complete', 'read_file'),
    tool: { name: 'read_file', arguments: { path: 'src/retry.ts', offset: 1, limit: 80 } },
  };
  expect(nowWords([read], {})).toBe('Reading retry.ts');
  expect(nowWords([thought(id, 'no heading', 'running')], {})).toBe('Thinking');
  expect(nowWords([], {})).toBe('Working');
});

it('gives each run of work to the answer it led to', () => {
  const id = 'owners';
  const run = (key: string): WorkRun => ({
    kind: 'work',
    id: key,
    items: [],
    continuing: false,
    compactionsBefore: 0,
  });
  const owners = workOwners([
    asked(id),
    run('first'),
    { ...answered(id), id: 'note' },
    run('second'),
    answered(id),
    asked(id),
    run('cut short'),
    { ...asked(id), id: 'next' },
    run('under way'),
  ]);
  expect(Object.fromEntries(owners)).toEqual({ first: 'note', second: `${id}-answer` });
});

it('shows only what the thread is doing while it works, in one line', async () => {
  expect(workView()).toBe('lite');
  const id = 'live';
  await open(thread(id, 'running'), [
    asked(id),
    thought(id, '**Planning the retry window**\n\nLooking at the queue first.'),
    command(id, 'Run the core tests around retries', 'running'),
  ]);
  expect(folds()).toHaveLength(0);
  const line = host.querySelector('.wf.is-now');
  expect(line?.getAttribute('role')).toBe('status');
  expect(line?.textContent).toBe('Running the core tests around retries');
  expect(host.textContent).not.toContain('Ran');
  expect(host.textContent).not.toContain('Thought for');
});

it('says Trying again on the one live line, never under a second Working', async () => {
  const id = 'retrying';
  const items = [asked(id), command(id, 'Run the retry tests', 'running')];
  const retry = { attempt: 2, maxAttempts: 5, retryAt: later(30), reason: 'rate limited' };
  await open({ ...thread(id, 'running'), retry }, items);
  expect([...host.querySelectorAll('.wf')].map((each) => each.textContent)).toEqual([
    'Trying again',
  ]);
  act(() => chooseWorkView('steps'));
  const lines = [...host.querySelectorAll('.wf')];
  expect(lines).toHaveLength(1);
  expect(lines[0].querySelector('.wf-h b')?.textContent).toBe('Trying again');
  expect(host.querySelector('.wf.is-status')).toBeNull();
});

it('says Working between an answer and the next step, but not under a turn just ending', async () => {
  const id = 'between';
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await open(thread(id, 'running'), [
      asked(id),
      command(id, 'Run the retry tests'),
      answered(id),
    ]);
    // The answer has just landed: the turn may be ending, so no line yet.
    expect(host.querySelector('.wf.is-now')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(host.querySelector('.wf.is-now')?.textContent).toBe('Working');
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the work behind an answer until the answer is asked for it', async () => {
  const id = 'done';
  await open(thread(id, 'idle'), [
    asked(id),
    thought(id, '**Planning the retry window**\n\nx'),
    command(id, 'Run the retry tests'),
    answered(id),
  ]);
  expect(folds()).toHaveLength(0);
  expect(host.querySelector('.wf.is-now')).toBeNull();
  expect(host.textContent).toContain('The retry window is 24 hours');
  const show = host.querySelector<HTMLButtonElement>('button[aria-label="Show the work"]')!;
  expect(show.getAttribute('aria-pressed')).toBe('false');
  act(() => show.click());
  expect(show.getAttribute('aria-pressed')).toBe('true');
  expect(folds()[0]?.textContent).toContain('Worked for');
  // Asked for, its steps show at once, above the answer.
  expect(host.querySelector('.wis')?.textContent).toContain('Run the retry tests');
  const order = [...host.querySelectorAll('.wf, .answer')].map((each) => each.className);
  expect(order[0]).toContain('wf');
  act(() => show.click());
  expect(folds()).toHaveLength(0);
});

it('shows every step when the user wants them, and remembers it', async () => {
  const id = 'steps';
  act(() => chooseWorkView('steps'));
  expect(localStorage.getItem('river-pilot-next-work-view')).toBe('steps');
  await open(thread(id, 'idle'), [asked(id), command(id, 'Run the retry tests'), answered(id)]);
  expect(folds()[0]?.textContent).toContain('Worked for');
  expect(host.querySelector('button[aria-label="Show the work"]')).toBeNull();
  act(() => chooseWorkView('lite'));
  expect(localStorage.getItem('river-pilot-next-work-view')).toBeNull();
  expect(folds()).toHaveLength(0);
});

it('chooses how much of the work shows in Settings › Look and keys', async () => {
  appStore.set({ threads: [] });
  await act(async () => {
    root.render(<SettingsPanel page="look" />);
  });
  const row = host.querySelector('[data-setting="work"]');
  expect(row?.textContent).toContain('Show the work');
  const [lite, steps] = row!.querySelectorAll('button');
  expect(lite.getAttribute('aria-pressed')).toBe('true');
  act(() => steps.click());
  expect(workView()).toBe('steps');
  expect(steps.getAttribute('aria-pressed')).toBe('true');
  act(() => lite.click());
  expect(workView()).toBe('lite');
});
