// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HumanNeed } from '../src/NeedsYou';
import { openBeside, resetBesideForTest, toggleBeside } from '../src/next/artifacts/beside';
import { isFolded, setFolded, toggleFolded } from '../src/next/data/panels';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { RailStrip } from '../src/next/rail/Rail';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const beside = () => JSON.parse(sessionStorage.getItem('river-pilot-next-beside') ?? '{}');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetPlace({ page: 'chief' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  setFolded('rail', false);
  setFolded('artifact', false);
  resetBesideForTest();
  sessionStorage.clear();
  localStorage.clear();
});

it('folds each side panel away and keeps it so on this computer', () => {
  expect(isFolded('rail')).toBe(false);
  toggleFolded('rail');
  expect(isFolded('rail')).toBe(true);
  expect(localStorage.getItem('river-pilot-next-rail-folded')).toBe('1');
  setFolded('artifact', true);
  expect(localStorage.getItem('river-pilot-next-artifact-folded')).toBe('1');
  toggleFolded('rail');
  expect(localStorage.getItem('river-pilot-next-rail-folded')).toBeNull();
  expect(isFolded('artifact')).toBe(true);
});

it('brings a folded artifact back when its card is clicked, and closes it only when shown', () => {
  openBeside('chat', 'report');
  setFolded('artifact', true);
  // A new artifact opening on its own leaves the pane folded.
  openBeside('chat', 'newer');
  expect(isFolded('artifact')).toBe(true);
  toggleBeside('chat', 'report');
  expect(isFolded('artifact')).toBe(false);
  expect(beside()).toEqual({ chat: 'report' });
  toggleBeside('chat', 'report');
  expect(beside()).toEqual({});
});

it('keeps the way back, a new thread and what needs you in the strip', () => {
  appStore.set({ notices: [] });
  setFolded('rail', true);
  const needs = [{ id: 'a' }, { id: 'b' }] as unknown as HumanNeed[];
  react(() => root.render(<RailStrip projects={[]} needs={needs} />));
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (each) => each.getAttribute('aria-label') === label || each.textContent === label,
    ) as HTMLButtonElement;
  // Focus left on the folded sidebar moves to the way back.
  expect(document.activeElement).toBe(button('Show the sidebar'));
  react(() => button('2 need you').click());
  expect(currentPlace().route).toEqual({ page: 'needs' });
  expect(button('2 need you').getAttribute('aria-current')).toBe('page');
  react(() => button('Show the sidebar').click());
  expect(isFolded('rail')).toBe(false);
});
