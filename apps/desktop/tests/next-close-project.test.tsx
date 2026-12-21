// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from '../src/api';
import { projectsOf } from '../src/next/data/model';
import {
  closeProject,
  offerUndo,
  projectCloseCost,
  reopenProject,
  stillClosed,
  type ClosedProject,
} from '../src/next/data/projectClose';
import { appStore } from '../src/next/data/store';
import { Rail } from '../src/next/rail/Rail';
import type { Action, Thread, Warp } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(),
  workflow: vi.fn(),
}));

const KEY = 'river-pilot-next-closed-projects';

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Projects/payments',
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
    warp: 'payments',
    ...patch,
  };
}

const warp: Warp = { id: 'payments', name: 'Payments', color: 2 };
const lead = thread('lead', { title: 'Fix refund webhooks', status: 'running' });
const worker = thread('worker', { title: 'Test refunds', parent: 'lead' });
const other = thread('other', { title: 'Speed up the ledger', placement: 'backlog' });

const actions = () => vi.mocked(act).mock.calls.map(([action]) => action as Action);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.mocked(act).mockClear();
  appStore.set({ notices: [], alerts: {}, threads: [lead, worker, other] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  offerUndo(null);
});

const payments = (threads: Thread[]) =>
  projectsOf({ threads, warps: [warp], repoUrls: {} }, undefined).find(
    (project) => project.key === 'warp:payments',
  );

it('leaves a warp whose threads are all closed out of the projects', () => {
  expect(payments([lead, worker, other])?.name).toBe('Payments');
  const closed = [lead, worker, other].map((each) => ({ ...each, placement: 'retired' as const }));
  expect(payments(closed)).toBeUndefined();
});

it('says what closing a project costs', () => {
  const project = payments([lead, worker, other])!;
  const idle = () => false;
  expect(projectCloseCost(project, new Map(), idle)).toEqual({ text: '', stops: false });
  expect(
    projectCloseCost(project, new Map([['worker', 2]]), (each) => each.status === 'running'),
  ).toEqual({
    text: 'One of its threads is working, and closing stops it. 2 of its requests leave Needs you.',
    stops: true,
  });
});

it('closes every thread of a project as one, and reopens each where it was', async () => {
  const project = payments([lead, worker, other])!;
  await closeProject(project);
  // Each root goes with the threads it started; the worker goes with its lead.
  expect(actions().map((action) => action.action === 'place_with_undo' && action.id)).toEqual([
    'lead',
    'other',
  ]);
  // The host refuses a reversible placement that names no command (session.rs), so each is one.
  for (const [, command] of vi.mocked(act).mock.calls)
    expect(command).toEqual({ id: expect.any(String), at: expect.any(Number) });
  const saved = JSON.parse(localStorage.getItem(KEY)!) as ClosedProject[];
  expect(saved[0]).toMatchObject({
    key: 'warp:payments',
    name: 'Payments',
    threads: [
      { id: 'lead', from: 'active' },
      { id: 'worker', from: 'active' },
      { id: 'other', from: 'backlog' },
    ],
  });
  const retired = [lead, worker, other].map((each) => ({ ...each, placement: 'retired' as const }));
  expect(stillClosed(saved, retired)).toHaveLength(1);
  // One thread reopened anywhere brings the project back instead.
  expect(stillClosed(saved, [{ ...lead }, ...retired.slice(1)])).toHaveLength(0);
  vi.mocked(act).mockClear();
  reopenProject(saved[0], retired);
  expect(actions()).toEqual([
    { action: 'set_placement', id: 'lead', placement: 'active' },
    { action: 'set_placement', id: 'worker', placement: 'active' },
    { action: 'set_placement', id: 'other', placement: 'backlog' },
  ]);
  expect(localStorage.getItem(KEY)).toBeNull();
});

it('closes a project from its card, asking first while it works, with Undo after', async () => {
  const project = payments([lead, worker, other])!;
  react(() =>
    root.render(<Rail projects={[project]} crew={[]} needs={[]} closed={[]} away={false} />),
  );
  const close = host.querySelector<HTMLButtonElement>('button[aria-label="Close Payments"]')!;
  react(() => close.click());
  const ask = host.querySelector('[aria-label="Close Payments?"]');
  expect(ask?.textContent).toContain('One of its threads is working, and closing stops it.');
  expect(actions()).toEqual([]);
  // Keep leaves it as it was.
  react(() => ask!.querySelector<HTMLButtonElement>('.tr-no')!.click());
  expect(host.querySelector('[aria-label="Close Payments?"]')).toBeNull();
  react(() => close.click());
  await react(async () => {
    host.querySelector<HTMLButtonElement>('.tg-ask .tr-yes')!.click();
  });
  expect(actions().filter((action) => action.action === 'place_with_undo')).toHaveLength(2);
  const strip = host.querySelector('.rail-undo');
  expect(strip?.textContent).toContain('Closed Payments');
  vi.mocked(act).mockClear();
  react(() => strip!.querySelector('button')!.click());
  expect(actions().map((action) => action.action)).toEqual(['undo_placement', 'undo_placement']);
  for (const [, command] of vi.mocked(act).mock.calls)
    expect(command).toEqual({ id: expect.any(String), at: expect.any(Number) });
  expect(host.querySelector('.rail-undo')).toBeNull();
  expect(localStorage.getItem(KEY)).toBeNull();
});

it('keeps a project closed as one under Closed, with Reopen', () => {
  const retired = [lead, worker, other].map((each) => ({ ...each, placement: 'retired' as const }));
  appStore.set({ threads: retired });
  const record: ClosedProject = {
    key: 'warp:payments',
    name: 'Payments',
    hue: 2,
    threads: [
      { id: 'lead', from: 'active' },
      { id: 'worker', from: 'active' },
      { id: 'other', from: 'active' },
    ],
    at: new Date().toISOString(),
  };
  const alone = thread('alone', { title: 'Old spike', placement: 'retired', warp: null });
  react(() =>
    root.render(
      <Rail
        projects={[]}
        crew={[]}
        needs={[]}
        closed={[...retired, alone]}
        closedProjects={[record]}
        away={false}
      />,
    ),
  );
  const fold = host.querySelector<HTMLButtonElement>('.tg-clh')!;
  // The project counts once; its threads are not listed again on their own.
  expect(fold.textContent).toBe('Closed2');
  react(() => fold.click());
  const rows = [...host.querySelectorAll('.cl')].map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain('Payments3 threads');
  expect(rows[1]).toContain('Old spike');
  react(() =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Reopen Payments"]')!.click(),
  );
  expect(actions().filter((action) => action.action === 'set_placement')).toHaveLength(3);
});
