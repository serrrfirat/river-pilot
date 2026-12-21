import { afterEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { createThread } from '../src/next/data/actions';
import type { Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => vi.mocked(workflow).mockReset());

function made(id: string, input: Record<string, unknown>): Thread {
  return {
    id,
    title: String(input.title),
    untitled: Boolean(input.untitled),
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
    queuePaused: false,
    warp: null,
  };
}

it('names a thread made without a title, as the host requires, and keeps it untitled', async () => {
  // ⌘N, the sidebar's + and Start a project name no title. The host refuses a create
  // with an empty one ("title must be a nonempty string"), which sent the window back
  // to the Chief.
  vi.mocked(workflow).mockImplementation(async (id, _operation, input) =>
    made(id, input as Record<string, unknown>),
  );
  const { created } = createThread({ cwd: '/home/dev/Projects/infra' });
  await created;
  const [, operation, input] = vi.mocked(workflow).mock.calls[0];
  expect(operation).toBe('create');
  expect(input).toMatchObject({ title: 'New thread', untitled: true });

  const named = createThread({ title: '  Captain  ', cwd: '/home/dev/Projects/infra' });
  await named.created;
  expect(vi.mocked(workflow).mock.calls[1][2]).toMatchObject({
    title: 'Captain',
    untitled: false,
  });
});
