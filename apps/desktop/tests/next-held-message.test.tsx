// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act } from '../src/api';
import { composerDraft } from '../src/composerDrafts';
import { Composer } from '../src/next/conversation/Composer';
import { Conversation } from '../src/next/conversation/Conversation';
import { appStore } from '../src/next/data/store';
import type { QueuedMessage, Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(async () => ({})),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const thread = {
  id: 'chief',
  title: 'Chief of Staff',
  cwd: '/home/dev',
  status: 'idle',
  model: '',
  effort: '',
  placement: 'active',
} as Thread;
const held = {
  id: 'half',
  threadId: thread.id,
  prompt: 'can you downlo',
  skills: [],
  attachments: [],
  state: 'queued',
} as unknown as QueuedMessage;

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
  vi.mocked(act).mockReset();
  vi.mocked(act).mockResolvedValue(null as never);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command: string) =>
    command === 'transcript_page'
      ? { threadId: thread.id, items: [], related: [], before: null }
      : null,
  );
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ threads: [], queued: [] });
});

const button = (name: string) =>
  [...host.querySelectorAll('button')].find((each) => each.textContent === name);
const show = async () => {
  appStore.set({ threads: [thread], queued: [held] });
  await react(async () => root.render(<Conversation thread={thread} speaker="chief" />));
};

it('shows a held message as not sent, with nothing working on an idle thread', async () => {
  await show();
  expect(host.querySelector('.me')?.textContent).toContain('can you downlo');
  expect(host.querySelector('.me small')?.textContent).toBe('Not sent yet');
  expect(host.querySelector('.wf.is-status')).toBeNull();
});

it('removes a held message on the click, and brings it back if the host refuses', async () => {
  let refuse!: (error: Error) => void;
  vi.mocked(act).mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
  await show();
  react(() => button('Remove')!.click());
  expect(act).toHaveBeenCalledWith({ action: 'delete_queued', id: 'chief', request: 'half' });
  expect(host.querySelector('.me')).toBeNull();
  await react(async () => refuse(new Error('no')));
  expect(host.querySelector('.me')?.textContent).toContain('can you downlo');
});

it('sends a held message into the turn at work', async () => {
  let taken!: (value: unknown) => void;
  vi.mocked(act).mockReturnValueOnce(new Promise((resolve) => (taken = resolve)) as never);
  await show();
  react(() => button('Send now')!.click());
  expect(act).toHaveBeenCalledWith({
    action: 'send_queued',
    id: 'chief',
    request: 'half',
    delivery: 'steer',
  });
  expect(host.querySelector('.me small')?.textContent).toBe('Sending');
  await react(async () => taken(null));
  // Still listed as held, as after a Stop: its way out is offered again.
  expect(button('Send now')).toBeTruthy();
});

it('leaves a half-typed message in the box on Tab while the thread works', async () => {
  const busy = { ...thread, status: 'running', draft: 'can you downlo' } as Thread;
  appStore.set({ threads: [busy], queued: [] });
  await react(async () => root.render(<Composer thread={busy} placeholder="Message" />));
  expect(host.textContent).not.toContain('Tab');
  vi.mocked(invoke).mockClear();
  const box = host.querySelector('textarea')!;
  const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  await react(async () => void box.dispatchEvent(tab));
  expect(tab.defaultPrevented).toBe(false);
  expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).not.toContain('compose_send');
  expect(composerDraft(busy).text).toBe('can you downlo');
});
