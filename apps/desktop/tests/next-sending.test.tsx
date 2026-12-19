// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { submit } from '../src/outbox';
import { Conversation } from '../src/next/conversation/Conversation';
import { useSending } from '../src/next/data/sending';
import { appStore } from '../src/next/data/store';
import { threadState } from '../src/next/pages/ThreadPage';
import type { Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const thread = {
  id: 'ask',
  title: 'Ask the Chief',
  cwd: '/home/dev/Projects/web',
  status: 'idle',
  model: '',
  effort: '',
  placement: 'active',
} as Thread;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
// The host holds a sent message until the test lets it go.
let hold: Promise<void>;
let release: () => void;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollTo = vi.fn();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  hold = new Promise((resolve) => (release = resolve));
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === 'transcript_page')
      return {
        threadId: (args as { threadId: string }).threadId,
        items: [],
        related: [],
        before: null,
      };
    if (command === 'compose_send') return hold;
    return null;
  });
  appStore.set({ threads: [thread] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  release();
});

it('says Working with the message, before the host or the model has said anything', async () => {
  let header = '';
  function Header() {
    header = threadState(thread, 0, useSending(thread.id)).text;
    return null;
  }
  await act(async () => {
    root.render(
      <>
        <Header />
        <Conversation thread={thread} speaker="worker" />
      </>,
    );
  });
  expect(host.querySelector('.wf.is-status')).toBeNull();
  expect(header).toBe('Idle');
  act(() => {
    void submit(
      {
        id: crypto.randomUUID(),
        threadId: thread.id,
        prompt: 'What changed overnight?',
        skills: [],
        attachments: [],
        delivery: 'steer',
      },
      null,
    ).catch(() => {});
  });
  // The same commit shows the message, Working under it, and Working in the header.
  expect(host.querySelector('.me.is-pending')?.textContent).toContain('What changed overnight?');
  expect(host.querySelector('.wf.is-status')?.textContent).toBe('Working');
  expect(header).toBe('Working');
});

it('reads a thread that is busy with its threads as waiting on them, not as Working', () => {
  expect(threadState({ ...thread, status: 'delegating' }, 0, true).text).toBe('Delegating');
  expect(threadState(thread, 1, true).text).toBe('Waits on you');
});
