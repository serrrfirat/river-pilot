// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act as hostAct, backend, workflow } from '../src/api';
import {
  CHIEF_SKILL,
  HELD_KEY,
  resetFirstRunForTest,
  seenBefore,
  useFirstRun,
  useHeldMessage,
  useHeldSender,
  useHeldStalled,
} from '../src/next/data/firstRun';
import { appStore } from '../src/next/data/store';
import { FirstRun } from '../src/next/pages/FirstRun';
import { resetImportOfferForTest } from '../src/next/pages/ImportSheet';
import type { ModelList, ProviderConfig, Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
// What the providers list: none until a test connects one.
let listed: ModelList['models'] | undefined;
vi.mock('../src/model-catalog', async (original) => ({
  ...(await original<typeof import('../src/model-catalog')>()),
  useModelCatalog: () => ({
    list: listed && { models: listed, errors: [] },
    refreshing: false,
    error: '',
    refetch: () => {},
  }),
}));
// Connecting is Settings › Models' own, tested there: the steps only place it.
vi.mock('../src/next/settings/ProvidersPage', async (original) => ({
  ...(await original<typeof import('../src/next/settings/ProvidersPage')>()),
  Providers: () => <div className="providers-here" />,
}));

const HOME = '/Users/sam/Documents/Chief of Staff';
const anthropic = { id: 'anthropic', name: 'Anthropic' } as ProviderConfig;
const opus = {
  id: 'anthropic/claude-opus-5-5',
  model: 'claude-opus-5-5',
  provider: 'anthropic',
  providerName: 'Anthropic',
  api: 'messages',
} as ModelList['models'][number];

let root: Root;
let host: HTMLDivElement;
let sessions: unknown[];
let home: () => Promise<string>;

const text = () => host.textContent ?? '';
const heading = () => host.querySelector('h1')?.textContent;
const button = (name: string) =>
  [...host.querySelectorAll('button')].find(
    (each) => each.textContent?.replace('↵', '').trim() === name,
  );
async function click(name: string) {
  const target = button(name);
  expect(target, `${name} in ${text()}`).toBeDefined();
  await act(async () => target!.click());
  await act(async () => {});
}
async function write(words: string) {
  const box = host.querySelector('textarea')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(box, words);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await act(async () => {});
}
const calls = (method: string) =>
  vi.mocked(backend).mock.calls.filter(([name]) => name === method).length;
const made = () =>
  vi
    .mocked(workflow)
    .mock.calls.filter(([, operation]) => operation === 'create')
    .map(([id, , input]) => ({ id, ...(input as Record<string, unknown>) }));
const sent = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'compose_send')
    .map(([, args]) => (args as { message: Record<string, unknown> }).message);
const acted = (action: string) =>
  vi
    .mocked(hostAct)
    .mock.calls.map(([each]) => each as unknown as Record<string, unknown>)
    .filter((each) => each.action === action);

/** A fresh computer: no provider unless `providers` says, no default folder, welcome not past. */
function fresh(providers: ProviderConfig[] = []) {
  const { config } = appStore.get();
  appStore.set({
    config: { ...config, providers, defaultWorkspace: '', defaultModel: 'claude-opus-5-5' },
    threads: [],
    welcome: { threadId: null, dismissed: false },
  });
}

/** The window: the phase decided as the app decides it, and the steps while they show. */
function Window({ chief }: { chief?: Thread }) {
  const phase = useFirstRun(true, true);
  useHeldSender(chief);
  const held = useHeldMessage();
  const stalled = useHeldStalled();
  return (
    <>
      <span className="phase">{phase}</span>
      {held && <span className="held">{held}</span>}
      {stalled && <span className="stalled" />}
      {phase === 'guide' && <FirstRun />}
    </>
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  resetFirstRunForTest();
  resetImportOfferForTest();
  listed = undefined;
  sessions = [];
  home = async () => HOME;
  vi.mocked(backend).mockReset();
  vi.mocked(backend).mockImplementation(async (method: string) => {
    if (method === 'chief_home') return home();
    return {};
  });
  vi.mocked(workflow).mockReset();
  vi.mocked(workflow).mockImplementation(async (id: string, operation: string, input: unknown) => {
    if (operation === 'import_candidates') return sessions;
    if (operation === 'create')
      return { id, ...(input as object), status: 'idle', placement: 'active' } as Thread;
    return null;
  });
  vi.mocked(hostAct).mockReset();
  vi.mocked(hostAct).mockResolvedValue(null);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(null);
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it('walks a fresh computer from hello to the first message, which starts the Chief in its own folder', async () => {
  fresh([anthropic]);
  listed = [opus];
  await act(async () => root.render(<Window />));
  await act(async () => {});
  expect(host.querySelector('.phase')?.textContent).toBe('guide');
  expect(heading()).toBe('Hi, I’m your Chief of Staff.');
  expect(host.querySelectorAll('.fr-dots li')).toHaveLength(3);

  await click('Get started');
  expect(heading()).toBe('A model to think with');
  // Connected already: it says with what, and goes on.
  expect(host.querySelector('.fr-ok')?.textContent).toContain('Thinking with');
  expect(button('Skip for now')).toBeUndefined();
  await click('Continue');

  expect(heading()).toBe('What should I start on?');
  expect(host.querySelector('.fr-model')?.textContent).not.toContain('Waits for a model');
  await write('Fix the flaky retry test in the scheduler');

  // The Chief's folder, made by the host, is where it starts and where new threads start.
  expect(calls('dismiss_welcome')).toBe(1);
  expect(calls('chief_home')).toBe(1);
  expect(acted('set_config')).toEqual([
    { action: 'set_config', patch: { defaultWorkspace: HOME } },
  ]);
  const [chief] = made();
  expect(chief).toMatchObject({ title: 'Chief of Staff', cwd: HOME });
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toMatchObject({
    threadId: chief.id,
    prompt: 'Fix the flaky retry test in the scheduler',
    skills: [CHIEF_SKILL],
  });
  expect(acted('set_delegate')).toEqual([{ action: 'set_delegate', id: chief.id, delegate: true }]);

  // The steps give way to the app, the sidebar coming in, and never show again.
  expect(host.querySelector('.phase')?.textContent).toBe('landing');
  expect(seenBefore()).toBe(true);
  await act(async () => vi.advanceTimersByTime(800));
  expect(host.querySelector('.phase')?.textContent).toBe('app');
});

it('lets the first message wait for a model, and sends it the moment one is connected', async () => {
  fresh();
  await act(async () => root.render(<Window />));
  await act(async () => {});
  await click('Get started');
  // Nothing to think with: the providers to connect, Continue waits, Skip goes on.
  expect(host.querySelector('.providers-here')).not.toBeNull();
  expect(button('Continue')?.disabled).toBe(true);
  await click('Skip for now');

  expect(heading()).toBe('What should I start on?');
  expect(host.querySelector('.fr-model')?.textContent).toContain('Waits for a model');
  await write('What can you do?');
  // It waits on this computer, and the app opens around it.
  expect(host.querySelector('.held')?.textContent).toBe('What can you do?');
  expect(localStorage.getItem(HELD_KEY)).toBe('What can you do?');
  expect(host.querySelector('.phase')?.textContent).toBe('landing');
  expect(made()).toHaveLength(0);

  // A model comes: the Chief starts with the message, as it would have when it was written.
  listed = [opus];
  fresh([anthropic]);
  await act(async () => {});
  await vi.waitFor(() => expect(made()).toHaveLength(1));
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toMatchObject({ prompt: 'What can you do?', skills: [CHIEF_SKILL] });
  expect(host.querySelector('.held')).toBeNull();
  expect(localStorage.getItem(HELD_KEY)).toBeNull();
});

it('keeps a waiting message that couldn’t start the Chief, and tries once, not again and again', async () => {
  localStorage.setItem(HELD_KEY, 'What can you do?');
  resetFirstRunForTest();
  fresh([anthropic]);
  listed = [opus];
  home = async () => {
    throw new Error('Permission denied: ~/Documents');
  };
  await act(async () => root.render(<Window />));
  await act(async () => {});
  await act(async () => vi.advanceTimersByTime(100));
  expect(calls('chief_home')).toBe(1);
  expect(made()).toHaveLength(0);
  expect(host.querySelector('.held')?.textContent).toBe('What can you do?');
  expect(host.querySelector('.stalled')).not.toBeNull();
});

it('shows the sessions step only when there are sessions to bring', async () => {
  sessions = [
    {
      source: 'claude',
      path: '/sessions/0.jsonl',
      cwd: '/Users/sam/Code/storefront',
      title: 'Add pagination',
      modified: '2026-11-24T09:00:00Z',
      project: 'storefront',
      session: 's-0',
    },
  ];
  fresh([anthropic]);
  listed = [opus];
  await act(async () => root.render(<Window />));
  await act(async () => {});
  expect(host.querySelectorAll('.fr-dots li')).toHaveLength(4);
  await click('Get started');
  await click('Continue');
  expect(heading()).toBe('Bring your sessions?');
  expect(text()).toContain('1 Claude Code session');
  await click('Not now');
  expect(heading()).toBe('What should I start on?');
  // Back goes to the step before, which stays, so the dots don't move under the user.
  await click('Back');
  expect(heading()).toBe('Bring your sessions?');
});

it('opens a computer that has threads on the app, and holds the steps while they make threads', async () => {
  function Probe({ ready, fresh: isFresh }: { ready: boolean; fresh: boolean }) {
    return <span className="phase">{useFirstRun(ready, isFresh)}</span>;
  }
  await act(async () => root.render(<Probe ready={false} fresh />));
  expect(host.querySelector('.phase')?.textContent).toBe('unknown');
  await act(async () => root.render(<Probe ready fresh />));
  expect(host.querySelector('.phase')?.textContent).toBe('guide');
  // The Chief the steps start is a thread: the steps stay until they end.
  await act(async () => root.render(<Probe ready fresh={false} />));
  expect(host.querySelector('.phase')?.textContent).toBe('guide');

  resetFirstRunForTest();
  await act(async () => root.render(<Probe ready={false} fresh={false} />));
  await act(async () => root.render(<Probe ready fresh={false} />));
  expect(host.querySelector('.phase')?.textContent).toBe('app');
  expect(seenBefore()).toBe(true);
});
