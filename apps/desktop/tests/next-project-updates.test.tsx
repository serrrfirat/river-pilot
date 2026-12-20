// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { HumanNeed } from '../src/NeedsYou';
import type { Project } from '../src/next/data/model';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { bunched, lineOf, turnsOf } from '../src/next/data/turns';
import { ProjectUpdates } from '../src/next/pages/ProjectUpdates';
import type { Item, Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const lead = {
  id: 'lead',
  title: 'Keep the CI fast',
  cwd: '/home/dev/Projects/infra',
  status: 'idle',
  placement: 'active',
  lastUsedAt: '2026-12-19T09:00:00Z',
} as Thread;
const chief = { id: 'chief', title: 'Chief of Staff', delegate: true } as Thread;

let seq = 0;
const say = (kind: Item['kind'], text: string, at: string, more: Partial<Item> = {}): Item => ({
  id: `${kind}-${++seq}`,
  seq,
  threadId: lead.id,
  kind,
  state: 'complete',
  text,
  at,
  ...more,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let items: Item[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-19T12:00:00Z') });
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
    command === 'transcript_page'
      ? { threadId: (args as { threadId: string }).threadId, items, related: [], before: null }
      : null,
  );
  resetPlace({ page: 'project', key: 'cwd:infra' });
  appStore.set({ threads: [lead, chief] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const project = (threads: Thread[]): Project => ({
  key: 'cwd:infra',
  name: 'Infra',
  warp: null,
  cwd: lead.cwd,
  hue: 0,
  roots: threads.map((thread) => ({ thread, children: [] })),
});

async function show(needs: HumanNeed[] = [], threads = [lead]) {
  await react(async () =>
    root.render(
      <ProjectUpdates
        project={project(threads)}
        needs={needs}
        lead={threads[0]}
        captain={false}
        prs={[]}
      />,
    ),
  );
  await react(async () => new Promise((done) => setTimeout(done, 0)));
}

const text = (selector: string) =>
  [...host.querySelectorAll(selector)].map((each) => each.textContent?.replace(/\s+/g, ' ').trim());

it('reads a transcript as requests and what the thread said once it was through', () => {
  const transcript = [
    say('user', 'Why does the nightly cache miss?\nIt used to hit.', '2026-12-18T10:00:00Z'),
    say('assistant', 'I’ll look at the cache key first.', '2026-12-18T10:01:00Z'),
    say('assistant', 'Working on it', '2026-12-18T10:02:00Z', { display: 'background' }),
    say(
      'assistant',
      'The key included the **runner image**. Keyed on the lockfile now.',
      '2026-12-18T10:09:00Z',
    ),
    say('user', 'Answers to your questions (ID q): […]', '2026-12-18T11:00:00Z', {
      answerTo: 'q',
      message: {
        type: 'answer',
        question: 'q',
        via: 'needs_you',
        questions: [
          { id: 'a', question: 'Which pool?', answer: { selected: ['API pool'], text: '' } },
          { id: 'b', question: 'Limit?', answer: { selected: [], text: '', skipped: true } },
        ],
      },
    }),
    say('assistant', 'Raised the API pool cap to 20.', '2026-12-18T11:05:00Z'),
    say('peer', 'From the Chief: check the TLS renewals', '2026-12-19T08:00:00Z', {
      from: 'chief',
    }),
  ];
  const turns = turnsOf(transcript, true);
  expect(
    turns.map((turn) => [turn.asked?.by, turn.asked?.words, turn.reply?.text ?? null, turn.open]),
  ).toEqual([
    [
      'you',
      'Why does the nightly cache miss?',
      'The key included the **runner image**. Keyed on the lockfile now.',
      false,
    ],
    ['answered', 'API pool; skipped', 'Raised the API pool cap to 20.', false],
    ['thread', 'From the Chief: check the TLS renewals', null, true],
  ]);
  // What someone quoted is not what they asked.
  expect(lineOf('> Needs you · River Pilot\n> **Disk almost full**\n\nWhy so full?')).toBe(
    'Why so full?',
  );
  // A session brought over before its times were kept reads as one moment.
  const moment = ['01.000', '01.020', '01.050'].map((ms) => ({
    key: ms,
    open: false,
    at: `2026-12-19T22:49:${ms}Z`,
  }));
  expect(bunched(moment)).toBe(true);
  expect(bunched(moment.slice(0, 2))).toBe(false);
  expect(bunched([...moment, { key: 'later', open: false, at: '2026-12-19T22:52:00Z' }])).toBe(
    false,
  );
});

it('leads with where the project stands, what waits on you and the latest word', async () => {
  items = [
    say('user', 'Why does the nightly cache miss?', '2026-12-17T10:00:00Z'),
    say('assistant', 'The cache key included the runner image. Fixed.', '2026-12-17T10:09:00Z'),
    say('user', 'Drop the staging deploy step', '2026-12-18T15:00:00Z'),
    say(
      'assistant',
      'Removed the staging deploy job.\n\nMain still deploys after checks.',
      '2026-12-18T15:04:00Z',
    ),
    say('user', 'Check the autoscaling limits', '2026-12-19T09:00:00Z'),
    say(
      'assistant',
      'Raised the cap to **20 nodes** and set an alert at 16.',
      '2026-12-19T09:06:00Z',
    ),
  ];
  const need = {
    id: 'decision:canary',
    kind: 'decision',
    declaredKind: 'decision',
    dismissed: false,
    title: 'Re-run the canary now?',
    threadId: lead.id,
    threadTitle: lead.title,
    since: '2026-12-19T10:00:00Z',
  } as HumanNeed;
  await show([need]);
  expect(text('.pu-stand h2')).toEqual(['Waiting on you']);
  expect(text('.pu-stand p')).toEqual(['1 thing waits on you · 1 thread']);
  expect(text('.pu-waits .ev-row')).toEqual(['Re-run the canary now?Decision · Keep the CI fast']);
  // The latest word in full, under what it answered.
  expect(text('.pu-latest .pu-ask')).toEqual(['You asked Check the autoscaling limits']);
  expect(host.querySelector('.pu-latest strong')?.textContent).toBe('20 nodes');
  // The earlier ones by day, newest first, each its request and its first paragraph.
  expect(text('.pu-day h4')).toEqual(['Yesterday', 'Thursday']);
  expect(text('.pu-said')).toEqual([
    'Removed the staging deploy job.',
    'The cache key included the runner image. Fixed.',
  ]);
  host.querySelector<HTMLButtonElement>('.pu-waits .ev-row')!.click();
  expect(currentPlace().route).toEqual({ page: 'needs', id: need.id });
});

it('says no time for a session brought over in one moment, and what the lead is on now', async () => {
  const at = (ms: string) => `2026-12-19T22:49:01.${ms}Z`;
  items = [
    say('user', 'Port the parser', at('001')),
    say('assistant', 'Ported it.', at('002')),
    say('user', 'Add the tests', at('003')),
    say('assistant', 'Added twelve tests.', at('004')),
    say('user', 'Now the docs', at('005')),
  ];
  // Its own thread, so the transcript isn't the one an earlier test read.
  await show([], [{ ...lead, id: 'imported', status: 'running' }]);
  expect(text('.pu-stand h2')).toEqual(['Working now']);
  expect(text('.pu-stand p')).toEqual(['On Keep the CI fast · 1 thread']);
  expect(text('.pu-now')).toEqual(['Working on it nowYou asked Now the docs']);
  expect(host.querySelector('.pu time')).toBeNull();
  expect(text('.pu-day h4')).toEqual([]);
  expect(text('.pu-said')).toEqual(['Ported it.']);
});
