// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appStore } from '../src/next/data/store';
import { NeedsPage } from '../src/next/pages/NeedsPage';
import type { NeedsYouNotice } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const notice = { id: 'n', title: 'Sign in again', text: 'It ran out.' } as NeedsYouNotice;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  appStore.set({ threads: [], notices: [], needsHuman: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ notices: [] });
  vi.useRealTimers();
});

const show = () => react(async () => root.render(<NeedsPage needs={[]} projects={[]} />));
const mark = () => host.querySelector('.all-clear .chief-mark')?.className;

it('opens empty on the Chief at rest', async () => {
  await show();
  expect(host.querySelector('h2')?.textContent).toBe('Nothing needs you');
  expect(mark()).toContain('is-rest');
});

it('makes a tick when the last card goes, then rests', async () => {
  appStore.set({ notices: [notice] });
  await show();
  expect(mark()).toBeUndefined();
  react(() => appStore.set({ notices: [] }));
  expect(host.querySelector('h2')?.textContent).toBe('That’s everything');
  expect(mark()).toContain('is-wait');
  react(() => vi.advanceTimersByTime(450));
  expect(mark()).toContain('is-done');
  react(() => vi.advanceTimersByTime(2600));
  expect(mark()).toContain('is-rest');
});
