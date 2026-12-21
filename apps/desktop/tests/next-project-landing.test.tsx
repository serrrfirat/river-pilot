// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { landingOf, projectsOf } from '../src/next/data/model';
import { currentPlace, go, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { Rail } from '../src/next/rail/Rail';
import type { Thread, Warp } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));

const HOME = '/home/dev/Projects';

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: `${HOME}/app`,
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
    warp: 'w1',
    ...patch,
  };
}

const art: Warp = { id: 'w1', name: 'Porchlight', color: 3 };
const projectOf = (threads: Thread[]) =>
  projectsOf({ threads, warps: [art], repoUrls: {} }, undefined, HOME)[0]!;

it('lands on the captain, else where the user was, else the latest thread', () => {
  const captain = thread('captain', {
    title: 'Porchlight Art Captain',
    persistent: { tickSecs: 60 },
  });
  const older = thread('older', { lastUsedAt: '2026-12-20T10:00:00Z', position: 1 });
  const newer = thread('newer', { lastUsedAt: '2026-12-21T10:00:00Z', position: 2 });
  const shut = thread('shut', { lastUsedAt: '2026-12-21T12:00:00Z', placement: 'retired' });
  expect(landingOf(projectOf([older, captain, newer]))?.id).toBe('captain');
  expect(landingOf(projectOf([older, captain, newer]), 'older')?.id).toBe('captain');
  // No captain: back where the user was, else the one used last; a closed one is never it.
  expect(landingOf(projectOf([older, newer, shut]), 'older')?.id).toBe('older');
  expect(landingOf(projectOf([older, newer, shut]), 'shut')?.id).toBe('newer');
  expect(landingOf(projectOf([older, newer, shut]))?.id).toBe('newer');
  // A closed thread is never where it lands back.
  expect(landingOf(projectOf([shut, older]), 'shut')?.id).toBe('older');
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetPlace({ page: 'chief' });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  localStorage.clear();
});

function render(threads: Thread[]) {
  appStore.set({ notices: [], alerts: {}, threads });
  const project = projectOf(threads);
  react(() =>
    root.render(<Rail projects={[project]} crew={[]} needs={[]} closed={[]} away={false} />),
  );
  return project;
}

const nameOf = () => host.querySelector<HTMLButtonElement>('.tg-n')!;

it('opens the captain from the project’s name, and its page from the right-click menu', () => {
  const threads = [
    thread('captain', { title: 'Porchlight Art Captain', persistent: { tickSecs: 60 } }),
    thread('worker', { title: 'Draw the porch', position: 1 }),
  ];
  render(threads);
  expect(nameOf().title).toBe('Open Porchlight Art Captain · right-click for the project page');
  react(() => nameOf().click());
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'captain' });

  react(() => {
    nameOf().dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
    );
  });
  const page = [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes('Open the project page'),
  );
  expect(page).toBeTruthy();
  react(() => page!.click());
  expect(currentPlace().route).toEqual({ page: 'project', key: 'warp:w1' });
});

it('without a captain, goes back to the thread last open in the project', () => {
  const threads = [
    thread('one', { lastUsedAt: '2026-12-21T10:00:00Z' }),
    thread('two', { lastUsedAt: '2026-12-20T10:00:00Z', position: 1 }),
  ];
  render(threads);
  expect(nameOf().title).toBe('Open its latest thread · right-click for the project page');
  react(() => go({ page: 'thread', id: 'two' }));
  react(() => go({ page: 'chief' }));
  react(() => nameOf().click());
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'two' });
});
