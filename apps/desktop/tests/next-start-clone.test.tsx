// @vitest-environment jsdom
import { invoke } from '@tauri-apps/api/core';
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openFileDialog } from '../src/fileDialog';
import { appStore } from '../src/next/data/store';
import { StartPage } from '../src/next/pages/StartPage';
import { defaultConfig } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/fileDialog', () => ({ openFileDialog: vi.fn() }));
vi.mock('../src/next/data/actions', () => ({ createThread: vi.fn(), send: vi.fn() }));
vi.mock('../src/model-catalog', () => ({
  useModelCatalog: () => ({
    list: { errors: [], models: [] },
    refreshing: false,
    error: '',
    refetch: () => {},
  }),
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appStore.set({ threads: [], home: '/Users/dev', config: { ...defaultConfig } });
  vi.mocked(invoke).mockReset();
  vi.mocked(openFileDialog).mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  react(() => root.render(<StartPage projects={[]} />));
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
});

const click = (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click');
  react(() => (element as HTMLElement).click());
};
const tab = (name: string) =>
  [...document.querySelectorAll('[role="tab"]')].find((each) => each.textContent === name);
const type = (input: HTMLInputElement, value: string) =>
  react(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const field = () => document.querySelector<HTMLInputElement>('[aria-label="Repository to clone"]')!;
const cloneButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>('.sp-clone button[type="submit"]')][0];
const into = () => document.querySelector('.sp-into')?.textContent ?? '';

it('clones a repository into ~/Projects and makes it the project', async () => {
  expect(tab('A folder here')?.getAttribute('aria-selected')).toBe('true');
  click(tab('Clone a repository'));
  expect(tab('Clone a repository')?.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(field());
  expect(cloneButton().disabled).toBe(true);
  type(field(), 'not a repository');
  expect(into()).toContain('isn’t a repository address');
  type(field(), 'https://github.com/example/tidewatch.git');
  expect(into()).toContain('~/Projects/tidewatch');
  let finish: (path: string) => void = () => {};
  vi.mocked(invoke).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  click(cloneButton());
  expect(invoke).toHaveBeenCalledWith('clone_repository', {
    repository: 'https://github.com/example/tidewatch.git',
    parent: null,
  });
  // The button says it is cloning at once, and the field waits.
  expect(cloneButton().textContent).toBe('Cloning…');
  expect(field().disabled).toBe(true);
  await react(async () => finish('/Users/dev/Projects/tidewatch'));
  expect(document.querySelector('.wp-value')?.textContent).toContain('tidewatch');
  expect(document.querySelector('.wp-sub')?.textContent).toBe('Cloned just now');
  expect(document.querySelector('[aria-label="What the first thread should do"]')).not.toBeNull();
});

it('clones into a folder the user picks, and keeps a refusal in the form', async () => {
  click(tab('Clone a repository'));
  vi.mocked(openFileDialog).mockResolvedValue('/Users/dev/Code');
  click(
    [...document.querySelectorAll('.sp-into button')].find(
      (each) => each.textContent === 'Change folder…',
    ),
  );
  await react(async () => {});
  type(field(), 'example/harbor');
  expect(into()).toContain('~/Code/harbor');
  vi.mocked(invoke).mockRejectedValue(new Error('Repository not found.'));
  await react(async () => cloneButton().click());
  expect(invoke).toHaveBeenCalledWith('clone_repository', {
    repository: 'example/harbor',
    parent: '/Users/dev/Code',
  });
  expect(document.querySelector('.sp-problem')?.textContent).toBe('Repository not found.');
  expect(cloneButton().textContent).toBe('Clone');
  expect(field().disabled).toBe(false);
  // Typing again clears it.
  type(field(), 'example/harbour');
  expect(document.querySelector('.sp-problem')).toBeNull();
});

it('keeps what was typed in each tab while the other is open', () => {
  const find = document.querySelector<HTMLInputElement>('.sp input')!;
  type(find, 'harb');
  click(tab('Clone a repository'));
  type(field(), 'example/harbor');
  click(tab('A folder here'));
  expect(find.value).toBe('harb');
  click(tab('Clone a repository'));
  expect(field().value).toBe('example/harbor');
});
