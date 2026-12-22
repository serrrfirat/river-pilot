// @vitest-environment jsdom
import { act as render } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from '../src/api';
import { useShown } from '../src/next/data/shown';
import { appStore } from '../src/next/data/store';
import type { Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

let root: Root;
function Shows({ id }: { id?: string }) {
  useShown(id);
  return null;
}
const show = (id?: string) => render(async () => root.render(<Shows id={id} />));
const told = () => vi.mocked(act).mock.calls.map(([action]) => action);
const glance = (id: string | null) => ({ action: 'select_thread', id, glance: true });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(act).mockClear();
  appStore.set({ ready: true, connection: 0, provisional: [] });
  root = createRoot(document.createElement('div'));
});
afterEach(() => render(async () => root.unmount()));

it('tells the host which conversation is on screen, and when none is', async () => {
  await show('captain');
  await show('captain');
  await show('worker');
  await show(undefined);
  expect(told()).toEqual([glance('captain'), glance('worker'), glance(null)]);
});

it('tells it again once the connection reopened', async () => {
  await show('captain');
  await render(async () => appStore.set({ connection: 1 }));
  expect(told()).toEqual([glance('captain'), glance('captain')]);
});

it('waits for the host to have the threads, and one made here', async () => {
  appStore.set({ ready: false, provisional: [{ id: 'new' } as Thread] });
  await show('new');
  await render(async () => appStore.set({ ready: true }));
  expect(told()).toEqual([]);
  await render(async () => appStore.set({ provisional: [] }));
  expect(told()).toEqual([glance('new')]);
});
