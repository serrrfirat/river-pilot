// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, workflow } from '../src/api';
import { rememberEfforts } from '../src/models';
import { ModelMenu } from '../src/next/conversation/ModelMenu';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { actOnThread, appStore } from '../src/next/data/store';
import { ThreadMenu } from '../src/next/pages/ThreadMenu';
import { defaultConfig, type Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/HostChip', () => ({ useOwnerSupports: () => true }));
vi.mock('../src/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
vi.mock('../src/next/data/actions', () => ({ forkThread: vi.fn() }));

const served = (provider: string, model: string, efforts = ['low', 'medium', 'high']) => ({
  id: `${provider}/${model}`,
  model,
  provider,
  providerName: provider,
  api: 'responses' as const,
  efforts,
});
const list = {
  errors: [],
  models: [
    served('openai', 'gpt-5.5', ['low', 'medium', 'high', 'xhigh']),
    served('anthropic', 'claude-opus-5-5'),
    served('chatgpt', 'gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'persistent']),
  ],
};
vi.mock('../src/model-catalog', () => ({
  useModelCatalog: () => ({ list, refreshing: false, error: '', refetch: () => {} }),
}));

function thread(patch: Partial<Thread> = {}): Thread {
  return {
    id: 'review',
    title: 'Review the retries',
    cwd: '/home/dev/Projects/web',
    model: 'gpt-5.5',
    effort: 'high',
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

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const shown = () => appStore.get().threads.find((each) => each.id === 'review')!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appStore.set({
    threads: [thread()],
    config: {
      ...defaultConfig,
      defaultModel: 'openai/gpt-5.5',
      defaultEffort: 'high',
      models: { 'gpt-5.5': { contextWindows: [400_000, 1_000_000], windows: {} } },
    },
  });
  resetPlace({ page: 'thread', id: 'review' });
  rememberEfforts(list.models);
  vi.mocked(act).mockReset().mockResolvedValue(undefined);
  vi.mocked(workflow).mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  document.body.replaceChildren();
});

/** Renders the header's menu for the thread as the store holds it. */
function Menu() {
  return <ThreadMenu thread={appStore.get().threads[0]} />;
}

const render = (node: React.ReactNode) => react(() => root.render(node));
const click = (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click');
  react(() => (element as HTMLElement).click());
};
const byText = (selector: string, text: string | RegExp) =>
  [...document.querySelectorAll(selector)].find((each) =>
    typeof text === 'string' ? each.textContent?.includes(text) : text.test(each.textContent ?? ''),
  );
const openMenu = () => click(document.querySelector('[aria-label="More for this thread"]'));
const settle = () => react(async () => {});
/** Moves a range input as a drag or an arrow key does. */
const slide = (input: HTMLInputElement, value: number) =>
  react(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

it('turns Acts for me on at once, and sends it', async () => {
  render(<Menu />);
  openMenu();
  const toggle = byText('[role="menuitemcheckbox"]', 'Acts for me')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  click(toggle);
  expect(shown().delegate).toBe(true);
  expect(act).toHaveBeenCalledWith({ action: 'set_delegate', id: 'review', delegate: true });
  // A worker can't act for you: the switch says why.
  appStore.set({ threads: [thread({ parent: 'lead' })] });
  render(<Menu />);
  openMenu();
  const worker = byText('[role="menuitemcheckbox"]', 'Acts for me') as HTMLButtonElement;
  expect(worker.disabled).toBe(true);
  expect(worker.textContent).toContain('isn’t a worker');
  await settle();
});

it('takes a refused change back', async () => {
  vi.mocked(act).mockRejectedValueOnce(new Error('refused'));
  const sent = actOnThread({
    action: 'set_persistent',
    id: 'review',
    persistent: { tickSecs: 3600 },
  });
  expect(shown().persistent).toEqual({ tickSecs: 3600 });
  await expect(sent).rejects.toThrow('refused');
  expect(shown().persistent).toBeUndefined();
});

it('renames in a sheet, and shows the new name before the host answers', async () => {
  render(<Menu />);
  openMenu();
  click(byText('[role="menuitem"]', 'Rename'));
  const input = document.querySelector<HTMLInputElement>('.sheet input')!;
  expect(document.activeElement).toBe(input);
  react(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input, 'Retries, second pass');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click(byText('.sheet button', /^Rename$/));
  expect(document.querySelector('.sheet')).toBeNull();
  expect(shown().title).toBe('Retries, second pass');
  expect(act).toHaveBeenCalledWith({
    action: 'set_title',
    id: 'review',
    title: 'Retries, second pass',
  });
  await settle();
});

it('sleeps until a time with a reminder', async () => {
  render(<Menu />);
  openMenu();
  click(byText('[role="menuitem"]', 'Sleep until'));
  click(byText('.sheet .seg button', 'In a week'));
  click(byText('.sheet button', /^Sleep$/));
  await settle();
  const [id, op, input] = vi.mocked(workflow).mock.calls[0];
  expect([id, op]).toEqual(['review', 'sleep_thread']);
  const days = (Date.parse((input as { until: string }).until) - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(6);
  expect(days).toBeLessThan(8);
  expect((input as { reminder: string }).reminder).toBe('Review the retries');
  expect(document.querySelector('.sheet')).toBeNull();
});

it('kills only a thread at work, and asks first', async () => {
  render(<Menu />);
  openMenu();
  expect((byText('[role="menuitem"]', 'Kill') as HTMLButtonElement).disabled).toBe(true);
  openMenu();
  appStore.set({ threads: [thread({ status: 'running' })] });
  render(<Menu />);
  openMenu();
  click(byText('[role="menuitem"]', 'Kill'));
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('goes on hold');
  click(byText('.sheet button', 'Kill it and its tools'));
  expect(act).toHaveBeenCalledWith({ action: 'kill_thread_and_tools', id: 'review' });
  await settle();
});

it('deletes after asking, and keeps the sheet with the reason when it fails', async () => {
  vi.mocked(act).mockRejectedValueOnce(new Error('The host is offline'));
  render(<Menu />);
  openMenu();
  click(byText('[role="menuitem"]', 'Delete'));
  click(byText('.sheet button', 'Delete thread'));
  await settle();
  expect(document.querySelector('.sheet [role="alert"]')?.textContent).toBe('The host is offline');
  click(byText('.sheet button', 'Delete thread'));
  await settle();
  expect(act).toHaveBeenLastCalledWith({ action: 'delete_thread', id: 'review' });
  expect(document.querySelector('.sheet')).toBeNull();
  expect(currentPlace().route).toEqual({ page: 'chief' });
});

it('chooses the model, its effort and its context window, by Send', async () => {
  const done = vi.fn();
  const Chooser = () => <ModelMenu thread={appStore.get().threads[0]} onDone={done} />;
  render(<Chooser />);
  // It opens on the effort: its name, the model under it, and a slider.
  expect(document.querySelector('.eff-word')?.textContent).toBe('High');
  expect(document.querySelector('.eff-model')?.textContent).toContain('gpt-5.5');
  const slider = document.querySelector<HTMLInputElement>('input[aria-label="Effort"]')!;
  expect(slider.getAttribute('aria-valuetext')).toBe('High');
  expect(document.querySelector('.eff-reset')).toBeNull();
  slide(slider, 3);
  expect(act).toHaveBeenLastCalledWith({
    action: 'set_model',
    id: 'review',
    model: 'gpt-5.5',
    effort: 'xhigh',
    contextWindow: null,
  });
  expect(shown().effort).toBe('xhigh');
  render(<Chooser />);
  expect(document.querySelector('.eff-word')?.textContent).toBe('Extra high');
  // Off the usual effort, a button takes it back.
  click(document.querySelector('.eff-reset'));
  expect(act).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'high' }));
  render(<Chooser />);
  click(byText('[aria-label="Context window"] button', '1M'));
  expect(act).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'set_model', contextWindow: 1_000_000 }),
  );
  // The model opens the list. A thread from before references named their
  // provider is still found in it.
  click(document.querySelector('.eff-model'));
  const current = document.querySelector('[role="radio"][aria-checked="true"]');
  expect(current?.textContent).toContain('gpt-5.5');
  // Another model keeps an effort it takes, and comes back to the slider.
  click(byText('.mdl-list [role="radio"]', 'claude-opus-5-5'));
  expect(act).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: 'anthropic/claude-opus-5-5', effort: 'high' }),
  );
  expect(document.querySelector('.mdl-list')).toBeNull();
  expect(document.querySelector('input[aria-label="Effort"]')).not.toBeNull();
  expect(done).not.toHaveBeenCalled();
  await settle();
});

it('offers Persistent at the far end where the backend lists it, as Codex does', async () => {
  appStore.set({ threads: [thread({ model: 'chatgpt/gpt-6.3-astra' })] });
  render(<ModelMenu thread={appStore.get().threads[0]} onDone={() => {}} />);
  const slider = document.querySelector<HTMLInputElement>('input[aria-label="Effort"]')!;
  expect(slider.max).toBe('4');
  expect(document.querySelector('.eff-stop.is-inf')?.textContent).toBe('∞');
  expect(document.querySelector('.eff-note')).toBeNull();
  slide(slider, 4);
  expect(act).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'set_model', effort: 'persistent' }),
  );
  render(<ModelMenu thread={appStore.get().threads[0]} onDone={() => {}} />);
  expect(document.querySelector('.eff-word')?.textContent).toBe('Persistent');
  expect(document.querySelector('.eff-note')?.textContent).toContain('much more of your plan');
  await settle();
});

it('keeps instructions and the scratchpad in the menu, not in tabs over the conversation', () => {
  render(<Menu />);
  openMenu();
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent);
  expect(items.some((text) => text?.startsWith('Instructions'))).toBe(true);
  expect(items.some((text) => text?.startsWith('Scratchpad'))).toBe(true);
  click(byText('[role="menuitem"]', 'Scratchpad'));
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'review', tab: 'scratchpad' });
});

it('finds a thread’s efforts by its bare model id too', async () => {
  appStore.set({ threads: [thread({ model: 'gpt-6.3-astra' })] });
  render(<ModelMenu thread={appStore.get().threads[0]} onDone={() => {}} />);
  const slider = document.querySelector<HTMLInputElement>('input[aria-label="Effort"]')!;
  expect(slider.max).toBe('4');
  expect(document.querySelector('.eff-stop.is-inf')?.textContent).toBe('∞');
  await settle();
});
