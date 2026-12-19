// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, workflow } from '../src/api';
import { submit } from '../src/outbox';
import { askInBranch } from '../src/next/data/actions';
import { branchPoints } from '../src/next/conversation/branches';
import type { Item, Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), workflow: vi.fn(), backend: vi.fn() }));
vi.mock('../src/outbox', async (original) => ({
  ...(await original<typeof import('../src/outbox')>()),
  submit: vi.fn(),
}));

const item = (id: string, kind: Item['kind'], extra: Partial<Item> = {}): Item =>
  ({ id, threadId: 't', kind, text: id, state: 'complete', ...extra }) as Item;

const source = {
  id: 'source',
  cwd: '/work/tides',
  model: 'model-a',
  effort: 'high',
  warp: 'w1',
} as Thread;

/** Waits until the work `askInBranch` leaves running has sent the message. */
const sent = () => vi.waitFor(() => expect(submit).toHaveBeenCalled());

beforeEach(() => {
  vi.mocked(act).mockReset();
  vi.mocked(workflow).mockReset();
  vi.mocked(submit).mockReset().mockResolvedValue(undefined);
});

describe('where Retry and an edit branch from', () => {
  it('ties each answer to the message it answers, and that message to the item before it', () => {
    const points = branchPoints(
      [
        item('ask-1', 'user'),
        item('tool', 'tool'),
        item('answer-1', 'assistant'),
        item('ask-2', 'user'),
        item('answer-2a', 'assistant'),
        item('answer-2b', 'assistant'),
      ],
      false,
    );
    expect(points.get('ask-1')).toMatchObject({ before: undefined });
    expect(points.get('answer-1')?.question.id).toBe('ask-1');
    expect(points.get('ask-2')).toMatchObject({ before: 'answer-1' });
    expect(points.get('answer-2b')).toMatchObject({ before: 'answer-1' });
    expect(points.get('answer-2b')?.question.id).toBe('ask-2');
  });

  it('leaves out a message whose earlier history has not loaded, and what answers it', () => {
    const points = branchPoints([item('ask', 'user'), item('answer', 'assistant')], true);
    expect(points.size).toBe(0);
  });

  it('asks again only what the user wrote: not another thread’s request or an answer', () => {
    const points = branchPoints(
      [
        item('first', 'user'),
        item('request', 'user', { from: 'other-thread' }),
        item('reply', 'assistant'),
        item('answered', 'user', {
          message: { type: 'answer', question: 'q', questions: [], via: 'question' },
        }),
        item('after', 'assistant'),
      ],
      false,
    );
    expect(points.has('request')).toBe(false);
    expect(points.has('answered')).toBe(false);
    // An answer after them still answers the last message the user wrote.
    expect(points.get('after')?.question.id).toBe('first');
  });
});

describe('asking again in a branch', () => {
  it('forks through the item before, moves the fork to the chosen model, then asks there', async () => {
    vi.mocked(act).mockImplementation(async (action) =>
      (action as { action: string }).action === 'fork_thread' ? { id: 'fork' } : null,
    );
    const pictures = [{ path: '/a/1.png', name: 'Image 1', mediaType: 'image/png' }];
    const id = await askInBranch(source, 'answer-1', 'Again, please', {
      model: 'model-b',
      attachments: pictures,
    });
    expect(id).toBe('fork');
    await sent();
    expect(vi.mocked(act).mock.calls.map(([action]) => action)).toEqual([
      { action: 'fork_thread', id: 'source', item: 'answer-1' },
      { action: 'set_model', id: 'fork', model: 'model-b', effort: 'high' },
    ]);
    expect(vi.mocked(submit).mock.calls[0][0]).toMatchObject({
      threadId: 'fork',
      prompt: 'Again, please',
      attachments: pictures,
    });
  });

  it('keeps the fork on its own model when none is chosen', async () => {
    vi.mocked(act).mockResolvedValue({ id: 'fork' });
    await askInBranch(source, 'answer-1', 'Again');
    await sent();
    expect(
      vi.mocked(act).mock.calls.map(([action]) => (action as { action: string }).action),
    ).toEqual(['fork_thread']);
  });

  it('starts a new thread in the same project, on the same model, for a first message', async () => {
    vi.mocked(workflow).mockImplementation(async (id) => ({ ...source, id }) as never);
    vi.mocked(act).mockResolvedValue(null);
    const id = await askInBranch(source, undefined, 'Start over');
    await sent();
    expect(vi.mocked(workflow).mock.calls[0]).toEqual([
      id,
      'create',
      expect.objectContaining({ projectOf: 'source', warp: 'w1' }),
    ]);
    expect(vi.mocked(act).mock.calls[0][0]).toEqual({
      action: 'set_model',
      id,
      model: 'model-a',
      effort: 'high',
    });
    expect(vi.mocked(submit).mock.calls[0][0]).toMatchObject({
      threadId: id,
      prompt: 'Start over',
    });
  });
});
