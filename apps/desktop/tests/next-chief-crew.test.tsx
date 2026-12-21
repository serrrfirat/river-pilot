// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HumanNeed } from '../src/NeedsYou';
import { crewOf } from '../src/next/data/model';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { Rail } from '../src/next/rail/Rail';
import type { Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Documents/Chief of Staff',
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
    warp: null,
    ...patch,
  };
}

const chief = thread('chief', { title: 'Chief of Staff', delegate: true });
const crew = crewOf(
  {
    threads: [
      chief,
      // One the Chief started in its folder; one the user started there stands on its own.
      thread('weekly', { title: 'Gather the weekly numbers', parent: 'chief' }),
      thread('welcome', { title: 'Welcome to River Pilot' }),
      thread('memory', { title: 'Memory', cwd: '/home/dev/.rp/memory-agent', memoryAgent: true }),
    ],
    warps: [],
    repoUrls: {},
  },
  chief,
);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appStore.set({ notices: [], alerts: {} });
  resetPlace({ page: 'chief' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  localStorage.clear();
});

const render = (needs: HumanNeed[] = []) =>
  react(() =>
    root.render(<Rail projects={[]} crew={crew} needs={needs} closed={[]} away={false} />),
  );
const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const rows = () => [...host.querySelectorAll('.chief-crew .tr-t')].map((each) => each.textContent);

it('folds the Chief’s own threads under it, and shows what needs you while folded', () => {
  render([{ id: 'n', threadId: 'weekly' }] as unknown as HumanNeed[]);
  expect(rows()).toEqual([]);
  const fold = button('Show the Chief’s own threads')!;
  expect(fold.getAttribute('aria-expanded')).toBe('false');
  expect(host.querySelector('.navi .tr-n')?.textContent).toBe('1');

  react(() => fold.click());
  expect(rows()).toEqual(['Gather the weekly numbers', 'Memory']);
  expect(localStorage.getItem('river-pilot-next-crew-open')).toBe('1');
  expect(host.querySelector('.navi .tr-n')).toBeNull();
  // The memory agent is turned off in Memory, not closed from its row.
  expect(button('Close Gather the weekly numbers')).not.toBeNull();
  expect(button('Close Memory')).toBeNull();

  react(() => button('Hide the Chief’s own threads')!.click());
  expect(rows()).toEqual([]);
  expect(localStorage.getItem('river-pilot-next-crew-open')).toBeNull();
});

it('shows them while one is on screen, and folding them then goes to the Chief', () => {
  resetPlace({ page: 'thread', id: 'memory' });
  render();
  expect(rows()).toEqual(['Gather the weekly numbers', 'Memory']);
  react(() => button('Hide the Chief’s own threads')!.click());
  expect(currentPlace().route).toEqual({ page: 'chief' });
  expect(rows()).toEqual([]);
});
