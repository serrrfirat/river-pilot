// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { composerDraft } from '../src/composerDrafts';
import type { HumanNeed } from '../src/NeedsYou';
import { aboutNeed, aboutNotice } from '../src/next/data/askAbout';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { NeedsPage } from '../src/next/pages/NeedsPage';
import type { NeedsYouNotice, Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const chief = {
  id: 'chief',
  title: 'Chief of Staff',
  cwd: '/home/dev/Documents/Chief of Staff',
  status: 'idle',
  placement: 'active',
  delegate: true,
  draft: '',
  model: '',
  effort: '',
} as Thread;

const disk: NeedsYouNotice = {
  id: 'Disk almost full',
  title: 'Disk almost full',
  text: '/System/Volumes/Data, which holds River Pilot’s threads, has 18.4 GiB free.\nFree space on /System/Volumes/Data.',
};

const rollout = {
  id: 'decision:rollout',
  kind: 'decision',
  declaredKind: 'decision',
  dismissed: false,
  version: '1',
  title: 'Roll out 4.2 to 10% now, or hold for the camera fix?',
  url: 'thread:release',
  threadId: 'release',
  threadTitle: 'Ship [4.2] to the beta ring',
  since: '2026-12-19T08:00:00Z',
  blockedOn: 'The rollout waits for your call.',
  context: 'Crash-free sessions are 99.6%.\n\nThe camera fix lands tomorrow.',
} as HumanNeed;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let sent: { threadId: string; prompt: string }[];
let refuse: boolean;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sent = [];
  refuse = false;
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === 'compose_send') {
      if (refuse) throw new Error('The host is gone');
      sent.push((args as { message: { threadId: string; prompt: string } }).message);
    }
    return null;
  });
  resetPlace({ page: 'needs' });
  appStore.set({ threads: [chief], notices: [disk], needsHuman: [] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ threads: [], notices: [] });
});

const settle = () => react(async () => new Promise((done) => setTimeout(done, 0)));

async function show(needs: HumanNeed[] = []) {
  await react(async () => root.render(<NeedsPage needs={needs} projects={[]} />));
}

async function type(words: string) {
  const box = host.querySelector<HTMLTextAreaElement>('.dec-chief textarea')!;
  await react(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, words);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return box;
}

const press = (box: Element, init: KeyboardEventInit) =>
  react(async () => {
    box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    await Promise.resolve();
  });

it('quotes a card for the Chief: its kind, where it came from, its question and its words', () => {
  expect(aboutNotice(disk, 'River Pilot')).toBe(
    [
      '> Needs you · River Pilot',
      '> **Disk almost full**',
      '> /System/Volumes/Data, which holds River Pilot’s threads, has 18.4 GiB free.',
      '> Free space on /System/Volumes/Data.',
    ].join('\n'),
  );
  expect(
    aboutNeed(rollout, { kind: 'Decision', headline: rollout.title, project: 'Mobile app' }),
  ).toBe(
    [
      '> Needs you · Decision from [Ship \\[4.2\\] to the beta ring](thread:release) in Mobile app',
      '> **Roll out 4.2 to 10% now, or hold for the camera fix?**',
      '> The rollout waits for your call.',
      '> Crash-free sessions are 99.6%.',
      '>',
      '> The camera fix lands tomorrow.',
    ].join('\n'),
  );
  const long = aboutNotice({ ...disk, text: 'Free space now. '.repeat(200) }, 'River Pilot');
  expect(long.length).toBeLessThan(1700);
  expect(long.endsWith('…')).toBe(true);
});

it('sends the Chief what the user asks about a card, with the card, and opens the answer', async () => {
  await show();
  expect(host.querySelector('.dec-q')?.textContent).toBe('Disk almost full');
  const box = await type('Why is it this full, and can you clear what we don’t need?');
  // Shift+Enter is a new line, not a send.
  await press(box, { key: 'Enter', shiftKey: true });
  expect(sent).toEqual([]);
  await press(box, { key: 'Enter' });
  await settle();
  expect(sent).toEqual([
    expect.objectContaining({
      threadId: 'chief',
      prompt: `${aboutNotice(disk, 'River Pilot')}\n\nWhy is it this full, and can you clear what we don’t need?`,
    }),
  ]);
  expect(currentPlace().route).toEqual({ page: 'chief', tab: 'conversation' });
});

it('asks about a thread’s decision too, naming the thread the Chief can read', async () => {
  appStore.set({ notices: [] });
  await show([rollout]);
  const box = await type('What would you pick?');
  await react(async () => {
    host.querySelector<HTMLButtonElement>('.dec-chief .send')!.click();
  });
  await settle();
  expect(sent[0].prompt).toContain(
    'Decision from [Ship \\[4.2\\] to the beta ring](thread:release)',
  );
  expect(sent[0].prompt.endsWith('\n\nWhat would you pick?')).toBe(true);
  expect(box.value).toBe('');
});

it('keeps what didn’t go in the Chief’s message box', async () => {
  refuse = true;
  await show();
  const box = await type('Can you clear some space?');
  await press(box, { key: 'Enter' });
  await settle();
  expect(sent).toEqual([]);
  expect(composerDraft(chief).text).toBe(
    `${aboutNotice(disk, 'River Pilot')}\n\nCan you clear some space?`,
  );
});

it('offers no box without a Chief of Staff, and none to send when it is empty', async () => {
  await show();
  expect(host.querySelector<HTMLButtonElement>('.dec-chief .send')!.disabled).toBe(true);
  await react(async () => appStore.set({ threads: [] }));
  expect(host.querySelector('.dec-chief')).toBeNull();
  expect(host.querySelector('.dec-q')?.textContent).toBe('Disk almost full');
});
