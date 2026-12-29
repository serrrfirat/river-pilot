// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { Conversation } from '../src/next/conversation/Conversation';
import { foldTalk, isTalk, talkWords, type TalkRun } from '../src/next/conversation/talk';
import { appStore } from '../src/next/data/store';
import type { Item, Thread } from '../src/types';
import type { WorkRun } from '../src/WorkBlock';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const AT = '2026-12-20T15:54:00.000Z';
const CHIEF = new Set(['chief']);
const later = (seconds: number) => new Date(Date.parse(AT) + seconds * 1000).toISOString();

const chief = {
  id: 'chief',
  title: 'Chief of Staff',
  cwd: '/home/dev/Documents/Chief of Staff',
  status: 'idle',
  model: '',
  effort: '',
  placement: 'active',
  delegate: true,
} as Thread;
const worker = (id: string, title: string) =>
  ({
    id,
    title,
    cwd: '/home/dev/Projects/web',
    status: 'running',
    model: '',
    effort: '',
  }) as Thread;

let seq = 0;
const item = (fields: Partial<Item> & Pick<Item, 'kind'>): Item => ({
  id: `i${++seq}`,
  threadId: 'chief',
  state: 'complete',
  text: '',
  at: later(seq),
  ...fields,
});
const mine = (text: string) => item({ kind: 'user', text });
const report = (from: string, text: string) =>
  item({ kind: 'peer', from, text, peer: { kind: 'message' } });
const request = (from: string, text: string) =>
  item({ kind: 'user', from, text, message: { type: 'request', text } as Item['message'] });
const answer = (text: string, fields: Partial<Item> = {}) =>
  item({ kind: 'assistant', text, ...fields });
const tool = (state: Item['state'] = 'complete') =>
  item({ kind: 'tool', state, tool: { name: 'bash', arguments: { command: 'ls' } } });
const work = (...items: Item[]): WorkRun => ({
  kind: 'work',
  id: items[0].id,
  items,
  continuing: false,
  compactionsBefore: 0,
});

it('tells talk between threads from talk with the user', () => {
  expect(isTalk(report('w1', 'Done'), 'chief')).toBe(true);
  expect(isTalk(request('w1', 'May I?'), 'chief')).toBe(true);
  expect(isTalk(answer('Yes, go ahead', { to: 'w1' }), 'chief')).toBe(true);
  expect(isTalk(answer('Waiting on the mini', { display: 'background' }), 'chief')).toBe(true);
  expect(isTalk(item({ kind: 'user', text: 'tick', scheduled: true }), 'chief')).toBe(true);
  expect(isTalk(answer('Here is where things stand'), 'chief')).toBe(false);
  expect(isTalk(answer('Both are done', { notification: true, to: 'w1' }), 'chief')).toBe(false);
  expect(isTalk(mine('How are the threads doing?'), 'chief')).toBe(false);
  // A worker's own task and its answer to it are its conversation; reports to it are not.
  expect(isTalk(request('chief', 'Fix the retries'), 'worker')).toBe(false);
  expect(isTalk(answer('Fixed', { to: 'chief' }), 'worker')).toBe(false);
  expect(isTalk(report('w2', 'FYI'), 'worker', CHIEF)).toBe(true);
  // What the Chief relays to it is part of its orders.
  expect(isTalk(report('chief', 'Firat says go'), 'worker', CHIEF)).toBe(false);
});

it("keeps a captain's orders and reports with the thread it answers to", () => {
  // The Chief started the captain: its orders and the captain's reports are the conversation.
  expect(isTalk(request('chief', 'Run /warp-captain for Evals'), 'captain', CHIEF)).toBe(false);
  expect(isTalk(answer('Evals is verified', { to: 'chief' }), 'captain', CHIEF)).toBe(false);
  expect(isTalk(report('chief', 'Firat approves more agents'), 'captain', CHIEF)).toBe(false);
  // Its workers' reports, what it hears from watching them, and ticks fold away.
  expect(isTalk(report('w1', 'Review found nothing'), 'captain', CHIEF)).toBe(true);
  const watched = item({ kind: 'peer', from: 'chief', text: 'Settled', peer: { kind: 'watch' } });
  expect(isTalk(watched, 'captain', CHIEF)).toBe(true);
  expect(isTalk(request('w1', 'May I?'), 'captain', CHIEF)).toBe(true);
  expect(isTalk(answer('Yes', { to: 'w1' }), 'captain', CHIEF)).toBe(true);
  expect(isTalk(item({ kind: 'user', text: 'tick', scheduled: true }), 'captain', CHIEF)).toBe(
    true,
  );
  // The Chief's own conversation still folds it all.
  expect(isTalk(request('chief', 'Run it'), 'chief', CHIEF)).toBe(true);
});

it('folds each stretch of talk, leaving the work before an answer with that answer', () => {
  const asked = mine('How are they doing?');
  const r1 = report('w1', 'Mini slot is free');
  const w1 = work(tool());
  const r2 = report('w2', 'No cargo-sort on PATH');
  const w2 = work(tool());
  const said = answer('Both are moving; one needs cargo-sort.');
  const folded = foldTalk([asked, r1, w1, r2, w2, said], 'chief');
  expect(folded.map((entry) => entry.kind)).toEqual(['user', 'talk', 'work', 'assistant']);
  const run = folded[1] as TalkRun;
  expect(run.entries).toEqual([r1, w1, r2]);
  expect(folded[2]).toBe(w2);
  expect(talkWords(run, { w1: 'Comment on artifacts', w2: 'Recover threads' })).toBe(
    'Heard from 2 threads',
  );
});

it('keeps work still under way outside, and settled work inside, at the end', () => {
  const r1 = report('w1', 'Done');
  const live = { ...work(tool('running')), continuing: true };
  expect(foldTalk([r1, live], 'chief').map((entry) => entry.kind)).toEqual(['talk', 'work']);
  const settled = work(tool());
  const folded = foldTalk([r1, settled, mine('ok')], 'chief');
  expect(folded.map((entry) => entry.kind)).toEqual(['talk', 'user']);
  expect((folded[0] as TalkRun).entries).toEqual([r1, settled]);
});

it('says who the talk was with, and whether this thread answered', () => {
  const names = { w1: 'Recover threads with broken images' };
  const heard = foldTalk([report('w1', 'a'), report('w1', 'b')], 'chief')[0] as TalkRun;
  expect(talkWords(heard, names)).toBe('Heard from Recover threads with broken images');
  const talked = foldTalk([request('w1', 'May I?'), answer('Yes', { to: 'w1' })], 'chief');
  expect(talkWords(talked[0] as TalkRun, names)).toBe(
    'Talked with Recover threads with broken images',
  );
  const alone = foldTalk([answer('Checking in', { display: 'background' })], 'chief');
  expect(talkWords(alone[0] as TalkRun, names)).toBe('Worked on its own');
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollTo = vi.fn();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
});

it("keeps workers' reports out of the Chief's conversation until asked for", async () => {
  const items = [
    mine('Where are we?'),
    answer('Two threads are working on it.'),
    report('w1', 'Mini stage matches crates; only 14 GiB free.'),
    report('w2', 'Mini slot FREE. Final pnpm check passed.'),
    request('w1', 'May I keep cargo-sort in the tools folder?'),
    answer('Yes, keep it there.', { to: 'w1' }),
  ].map((each) => ({ ...each, threadId: 'chief' }));
  vi.mocked(invoke).mockImplementation(async (name: string) =>
    name === 'transcript_page' ? { threadId: 'chief', items, related: [], before: null } : null,
  );
  appStore.set({
    threads: [chief, worker('w1', 'Recover threads'), worker('w2', 'Comment on artifacts')],
    items: [],
  });
  await act(async () => {
    root.render(<Conversation thread={chief} speaker="chief" />);
  });
  const text = host.textContent ?? '';
  expect(text).toContain('Two threads are working on it.');
  expect(text).not.toContain('Mini stage matches crates');
  expect(text).not.toContain('Yes, keep it there.');
  const line = host.querySelector<HTMLButtonElement>('.tk .wf-h')!;
  expect(line.textContent).toContain('Talked with 2 threads');
  expect(line.textContent).toContain('4 messages');
  expect(host.textContent).not.toContain('1 message');
  expect(line.getAttribute('aria-expanded')).toBe('false');
  await act(async () => line.click());
  expect(host.textContent).toContain('Mini stage matches crates');
  expect(host.textContent).toContain('Replied to');
  expect(host.textContent).toContain('Yes, keep it there.');
});

it("shows a captain the Chief started its orders and its reports, with its workers' folded", async () => {
  const captain = {
    ...worker('cap', 'Product Evals · Captain'),
    status: 'idle',
    persistent: { tickSecs: 3600 },
    reportsTo: 'chief',
  } as Thread;
  const items = [
    request('chief', 'Run /warp-captain for Product Evals.'),
    report('chief', 'Firat approves more agents for this build.'),
    report('w1', 'No issues found in the read-only review.'),
    answer('Product Evals is verified on the mini.', { to: 'chief' }),
  ].map((each) => ({ ...each, threadId: 'cap' }));
  vi.mocked(invoke).mockImplementation(async (name: string) =>
    name === 'transcript_page' ? { threadId: 'cap', items, related: [], before: null } : null,
  );
  appStore.set({ threads: [chief, captain, worker('w1', 'CLI review')], items: [] });
  await act(async () => {
    root.render(<Conversation thread={captain} speaker="captain" />);
  });
  const text = host.textContent ?? '';
  expect(text).toContain('Run /warp-captain for Product Evals.');
  expect(text).toContain('Firat approves more agents');
  expect(text).toContain('From Chief of Staff');
  expect(text).toContain('Product Evals is verified on the mini.');
  expect(text).toContain('Captain to Chief of Staff');
  expect(text).not.toContain('No issues found');
  expect(host.querySelector('.tk .wf-h')?.textContent).toContain('Heard from CLI review');
});

/** A message sent with the warp tool in the middle of a turn, as Codex captains answer. */
const sends = (to: string, text: string, output: unknown = { thread: to, event: 'e' }) =>
  item({
    kind: 'tool',
    tool: {
      name: 'warp',
      arguments: { op: 'send', thread: to, text },
      output: typeof output === 'string' ? output : JSON.stringify(output),
    },
  });

async function openCaptain(sent: Item[], status: Thread['status'] = 'running') {
  // Transcripts stay cached by thread, so each test opens its own.
  const id = `cap-${++seq}`;
  const captain = {
    ...worker(id, 'City Builder · Captain'),
    status,
    reportsTo: 'chief',
  } as Thread;
  const items = sent.map((each) => ({ ...each, threadId: id }));
  vi.mocked(invoke).mockImplementation(async (name: string) =>
    name === 'transcript_page' ? { threadId: id, items, related: [], before: null } : null,
  );
  appStore.set({ threads: [chief, captain, worker('w1', 'CLI review')], items: [] });
  await act(async () => {
    root.render(<Conversation thread={captain} speaker="captain" />);
  });
  return host.textContent ?? '';
}

it('shows what a captain sent the Chief with a tool as its own words', async () => {
  const text = await openCaptain([
    report('chief', 'Forget the animals.'),
    tool(),
    sends('chief', 'Wildlife stopped; drafts stay private.'),
    sends('w1', 'Please hold the release.'),
    sends('chief', 'This one was refused.', 'Error: no such request'),
    report('chief', 'Thanks. Next: France.'),
    tool('running'),
  ]);
  expect(text).toContain('Captain to Chief of Staff');
  expect(text).toContain('Wildlife stopped; drafts stay private.');
  expect(text).not.toContain('Please hold the release.');
  expect(text).not.toContain('This one was refused.');
});

it('says a thread worked where a long stretch ended with nothing said', async () => {
  const thought = (from: number, to: number, heading: string) =>
    item({ kind: 'reasoning', text: `**${heading}**`, at: later(from), doneAt: later(to) });
  await openCaptain(
    [
      { ...report('chief', 'First'), at: later(100) },
      thought(101, 120, 'Reading the plan'),
      { ...report('chief', 'Second'), at: later(121) },
      thought(130, 200, 'Reading regional designs'),
      thought(201, 680, 'Checking the roofs'),
      { ...report('chief', 'Third'), at: later(700) },
    ],
    'idle',
  );
  // Twenty seconds between two messages is not worth a line; nine minutes is.
  const lines = [...host.querySelectorAll('.wf .wf-h')].map((each) => each.textContent);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('Worked for 9m');
  expect(lines[0]).toContain('Checking the roofs');
});

it('leaves out the copies of linked items added for the agent', async () => {
  const text = await openCaptain([
    report(
      'chief',
      'Speed up assets.\n\nItems this message links to, as they read when it was sent:\n\nReferenced item by Principal at 2026-12-29 (thread t, item i).',
    ),
  ]);
  expect(text).toContain('Speed up assets.');
  expect(text).not.toContain('Items this message links to');
  expect(text).not.toContain('Referenced item');
});
