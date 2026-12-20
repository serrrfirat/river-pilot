// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act, workflow } from '../src/api';
import type { HumanNeed } from '../src/NeedsYou';
import { projectsOf, type Project } from '../src/next/data/model';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { lineOf, turnsOf } from '../src/next/data/turns';
import { foldersOf, ProjectSide, projectNotes } from '../src/next/pages/ProjectSide';
import { liveWords, ProjectUpdates, saidOf } from '../src/next/pages/ProjectUpdates';
import type { Item, MemoryNote, PullRequest, Thread, Warp } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Projects/infra',
    model: '',
    effort: '',
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    position: 0,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    unread: false,
    untitled: false,
    queuePaused: false,
    warp: 'infra',
    ...patch,
  };
}

const infra: Warp = { id: 'infra', name: 'Infra', color: 3 };
const chief = thread('chief', { title: 'Chief of Staff', delegate: true, warp: null });

let seq = 0;
const say = (
  threadId: string,
  kind: Item['kind'],
  text: string,
  at: string,
  more: Partial<Item> = {},
): Item => ({
  id: `${kind}-${++seq}`,
  seq,
  threadId,
  kind,
  state: 'complete',
  text,
  at,
  ...more,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
/** Each thread's transcript, as the host would page it. */
let transcripts: Record<string, Item[]>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-19T12:00:00Z') });
  transcripts = {};
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command !== 'transcript_page') return null;
    const id = (args as { threadId: string }).threadId;
    return { threadId: id, items: transcripts[id] ?? [], related: [], before: null };
  });
  vi.mocked(act).mockClear();
  vi.mocked(workflow).mockReset();
  resetPlace({ page: 'project', key: 'warp:infra' });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ threads: [], warps: [], needsHuman: [] });
  vi.useRealTimers();
});

/** The project the app would make of `threads`, as the sidebar and the page see it. */
function projectOf(threads: Thread[]): Project {
  appStore.set({ threads: [...threads, chief], warps: [infra] });
  const project = projectsOf(
    { ...appStore.get(), repoUrls: {} } as Parameters<typeof projectsOf>[0],
    chief,
  ).find((each) => each.key === 'warp:infra');
  if (!project) throw new Error('no Infra project');
  return project;
}

async function settle() {
  await react(async () => new Promise((done) => setTimeout(done, 0)));
  await react(async () => new Promise((done) => setTimeout(done, 0)));
}

async function showUpdates(
  threads: Thread[],
  {
    needs = [],
    captain,
    prs = [],
  }: { needs?: HumanNeed[]; captain?: Thread; prs?: PullRequest[] } = {},
) {
  const project = projectOf(threads);
  await react(async () =>
    root.render(<ProjectUpdates project={project} needs={needs} captain={captain} prs={prs} />),
  );
  await settle();
}

const text = (selector: string) =>
  [...host.querySelectorAll(selector)].map((each) => each.textContent?.replace(/\s+/g, ' ').trim());
const button = (name: string) =>
  [...host.querySelectorAll('button')].find((each) => each.textContent?.trim() === name);

it('reads a transcript as requests, what came of each, and what a thread is on now', () => {
  const transcript = [
    say(
      'lead',
      'user',
      'Why does the nightly cache miss?\nIt used to hit.',
      '2026-12-18T10:00:00Z',
    ),
    say('lead', 'assistant', 'I’ll look at the cache key first.', '2026-12-18T10:01:00Z'),
    say('lead', 'assistant', 'Working on it', '2026-12-18T10:02:00Z', { display: 'background' }),
    say(
      'lead',
      'assistant',
      'The key included the **runner image**. Keyed on the lockfile now.\n\nNightly hits again.',
      '2026-12-18T10:09:00Z',
    ),
    say('lead', 'user', 'Answers to your questions (ID q): […]', '2026-12-18T11:00:00Z', {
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
    say('lead', 'assistant', 'Raised the API pool cap to 20.', '2026-12-18T11:05:00Z'),
    say('lead', 'peer', 'From the Chief: check the TLS renewals', '2026-12-19T08:00:00Z', {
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
      'The key included the **runner image**. Keyed on the lockfile now.\n\nNightly hits again.',
      false,
    ],
    ['answered', 'API pool; skipped', 'Raised the API pool cap to 20.', false],
    ['thread', 'From the Chief: check the TLS renewals', null, true],
  ]);
  // What came of a thread's work is what it said last, in plain words.
  expect(saidOf(transcript)).toBe('Raised the API pool cap to 20.');
  expect(saidOf(transcript.slice(0, 4))).toBe(
    'The key included the runner image. Keyed on the lockfile now.',
  );
  // What someone quoted is not what they asked.
  expect(lineOf('> Needs you · River Pilot\n> **Disk almost full**\n\nWhy so full?')).toBe(
    'Why so full?',
  );
  // What it is on now comes from its latest request only, never from earlier work.
  const earlier = say('lead', 'tool', '', '2026-12-19T07:00:00Z', {
    tool: { name: 'bash', arguments: { command: 'npm test', description: 'Run the tests' } },
  } as Partial<Item>);
  const now = say('lead', 'tool', '', '2026-12-19T08:01:00Z', {
    state: 'running',
    tool: {
      name: 'bash',
      arguments: { command: 'openssl x509', description: 'Check the certificates' },
    },
  } as Partial<Item>);
  expect(liveWords([earlier, ...transcript, now], {})).toBe('Checking the certificates');
  expect(liveWords([earlier, ...transcript], {})).toBe('Working');
});

it('shows what waits on you, what runs now, and what finished lately with what came of it', async () => {
  const asking = thread('canary', {
    title: 'Watch the canary',
    status: 'waiting',
    lastUsedAt: '2026-12-19T11:00:00Z',
  });
  const running = thread('tls', {
    title: 'Renew the TLS certificates',
    status: 'running',
    lastUsedAt: '2026-12-19T11:58:00Z',
  });
  const captain = thread('captain', {
    title: 'Infra captain',
    persistent: { tickSecs: 3600 },
    lastUsedAt: '2026-12-19T11:59:00Z',
    sleep: { until: '2026-12-19T13:00:00Z', reminder: '', pending: false, tick: true },
  });
  const finished = [1, 2, 3, 4, 5, 6, 7].map((n) =>
    thread(`done-${n}`, {
      title: `Finished ${n}`,
      lastUsedAt: `2026-12-19T0${n}:00:00Z`,
      ...(n === 7 && { status: 'failed' as const }),
    }),
  );
  transcripts = {
    tls: [
      say('tls', 'user', 'Renew the certificates', '2026-12-19T11:50:00Z'),
      say('tls', 'tool', '', '2026-12-19T11:58:00Z', {
        state: 'running',
        tool: {
          name: 'bash',
          arguments: { command: 'certbot renew', description: 'Renew the certificates' },
        },
      } as Partial<Item>),
    ],
    'done-6': [
      say('done-6', 'user', 'Drop the staging deploy step', '2026-12-19T05:50:00Z'),
      say(
        'done-6',
        'assistant',
        'Removed the staging deploy job.\n\nMain still deploys.',
        '2026-12-19T06:00:00Z',
      ),
    ],
  };
  const question: Item = {
    id: 'which',
    threadId: asking.id,
    kind: 'question',
    state: 'pending',
    text: 'Roll back the canary?',
    at: '2026-12-19T11:00:00Z',
    request: {
      id: 'which',
      question: true,
      blocking: false,
      questions: [{ id: 'which', question: 'Roll back the canary?', options: ['Yes', 'No'] }],
    },
  };
  const ask = {
    id: 'decision:canary:which',
    kind: 'decision',
    declaredKind: 'decision',
    dismissed: false,
    title: question.text,
    threadId: asking.id,
    threadTitle: asking.title,
    since: '2026-12-19T11:00:00Z',
    itemId: question.id,
    question,
  } as HumanNeed;
  const action = {
    id: 'action:done-5',
    kind: 'decision',
    declaredKind: 'action',
    dismissed: false,
    title: 'Rotate the deploy key',
    threadId: 'done-5',
    threadTitle: 'Finished 5',
    since: '2026-12-19T10:00:00Z',
  } as HumanNeed;
  const pr = {
    id: 'pr-1',
    threadId: 'done-6',
    number: 42,
    title: 'Drop staging',
    url: 'https://github.com/acme/infra/pull/42',
    state: 'MERGED',
    mergedAt: '2026-12-19T06:30:00Z',
    isDraft: false,
    checks: 'passed',
  } as PullRequest;
  appStore.set({ needsHuman: [ask] });
  await showUpdates([asking, running, captain, ...finished], {
    needs: [ask, action],
    captain,
    prs: [pr],
  });
  expect(text('.pj-h')).toEqual(['Needs you2', 'Working now1', 'Done lately']);
  // An ask is answered here, and says which thread asks.
  expect(text('.pj .ask-card .ask-q')).toEqual(['Roll back the canary?']);
  expect(text('.pj .ask-card .ask-from')).toEqual(['Watch the canary']);
  // Anything else opens its card in Needs you.
  expect(text('.pj-row.is-need .pj-open')).toEqual(['Rotate the deploy key']);
  host.querySelector<HTMLButtonElement>('.pj-row.is-need .pj-open')!.click();
  expect(currentPlace().route).toEqual({ page: 'needs', id: action.id });
  // What runs now, one line each.
  expect(text('.pj-row.is-one .pj-open')).toEqual(['Renew the TLS certificates']);
  expect(text('.pj-row.is-one small')).toEqual(['Renewing the certificates']);
  // Finished lately, newest first: not the captain, not one that waits on you, five at first.
  expect(text('#pj-done ~ .pj-list .pj-open')).toEqual([
    'Finished 7',
    'Finished 6',
    'Finished 4',
    'Finished 3',
    'Finished 2',
  ]);
  const six = [...host.querySelectorAll('.pj-list .pj-row')].find((row) =>
    row.textContent?.includes('Finished 6'),
  )!;
  expect(six.querySelector('small')?.textContent).toBe('Removed the staging deploy job.');
  expect(six.querySelector('.pj-pr')?.getAttribute('aria-label')).toBe('Pull request #42, Merged');
  expect(text('.pj-tag.is-bad')).toEqual(['Stopped']);
  await react(async () => button('Show 1 more')!.click());
  await settle();
  expect(text('#pj-done ~ .pj-list .pj-open').at(-1)).toBe('Finished 1');
  expect(button('Show 1 more')).toBeUndefined();
  host.querySelector<HTMLButtonElement>('.pj-row.is-one .pj-open')!.click();
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'tls' });
});

it('says plainly when nothing runs and nothing is finished', async () => {
  await showUpdates([thread('fresh', { title: 'Fresh' })]);
  expect(text('.pj-h')).toEqual(['Working now', 'Done lately']);
  expect(text('.pj-none')).toEqual(['Nothing is running right now.', 'Nothing finished yet.']);
});

it('shows the real captain beside the project, or starts one', async () => {
  const worker = thread('worker', { title: 'Port the alerts', lastUsedAt: '2026-12-19T10:00:00Z' });
  const captain = thread('captain', {
    title: 'Infra captain',
    persistent: { tickSecs: 3600 },
    lastUsedAt: '2026-12-19T11:00:00Z',
  });
  let project = projectOf([worker, captain]);
  await react(async () =>
    root.render(<ProjectSide project={project} captain={captain} prs={[]} />),
  );
  expect(text('.pj-who')).toEqual(['Infra captainKeeping watch']);
  expect(text('.pj-side .pj-say')[0]).toBe(
    'Watches 1 thread here, folds in their finished work and tells you what changed.',
  );
  await react(async () => button('Message the captain')!.click());
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'captain' });

  // No captain: one starts here, in the project, running River's /warp-captain.
  vi.mocked(workflow).mockImplementation(() => new Promise(() => {}));
  project = projectOf([worker]);
  await react(async () =>
    root.render(<ProjectSide project={project} captain={undefined} prs={[]} />),
  );
  await react(async () => button('Give it a captain')!.click());
  const [id, operation, input] = vi.mocked(workflow).mock.calls[0];
  expect(operation).toBe('create');
  expect(input).toMatchObject({ title: 'Captain', warp: 'infra', projectOf: 'worker' });
  // It shows at once, setting up, until it takes the watch.
  const started = appStore.get().threads.find((each) => each.id === id)!;
  project = projectOf([worker, started]);
  await react(async () =>
    root.render(<ProjectSide project={project} captain={undefined} prs={[]} />),
  );
  expect(text('.pj-who')).toEqual(['CaptainSetting up']);

  // A folder's threads are named first: a captain watches a named project.
  const loose = { ...project, key: 'cwd:/home/dev/Projects/infra', warp: null };
  await react(async () =>
    root.render(<ProjectSide key="loose" project={loose} captain={undefined} prs={[]} />),
  );
  expect(button('Give it a captain')).toBeUndefined();
  await react(async () => button('Name this project')!.click());
  expect(document.querySelector('.sheet')?.textContent).toContain('Name “Infra”');
});

it('lists the folders a project works in and the memories kept for it', () => {
  const project = projectOf([
    thread('a', { cwd: '/home/dev/Projects/infra' }),
    thread('b', { cwd: '/home/dev/Projects/infra/.river-pilot/worktrees/b' }),
    thread('c', { cwd: '/home/dev/Projects/charts' }),
  ]);
  expect(foldersOf(project)).toEqual([
    ['/home/dev/Projects/infra', 2],
    ['/home/dev/Projects/charts', 1],
  ]);
  const note = (id: string, patch: Partial<MemoryNote>) =>
    ({
      id,
      scope: 'warp:infra',
      status: 'verified',
      importance: 1,
      recordedAt: '2026-12-01T00:00:00Z',
      text: id,
      ...patch,
    }) as MemoryNote;
  expect(
    projectNotes(
      [
        note('low', {}),
        note('high', { importance: 3 }),
        note('retired', { status: 'retired', importance: 5 }),
        note('elsewhere', { scope: 'global', importance: 5 }),
        note('proposed', { status: 'candidate', recordedAt: '2026-12-02T00:00:00Z' }),
      ],
      'infra',
    ).map((each) => each.id),
  ).toEqual(['high', 'proposed', 'low']);
});
