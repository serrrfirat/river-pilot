// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { approve } from '../src/next/data/actions';
import { resetDeclinesForTest, UNDO_MS } from '../src/next/data/declines';
import { ApprovalBar } from '../src/next/pages/AskForms';
import type { Item } from '../src/types';

vi.mock('../src/next/data/actions', () => ({
  answer: vi.fn(),
  approve: vi.fn(),
  explain: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const item = {
  id: 'a1',
  threadId: 't1',
  kind: 'approval',
  state: 'pending',
  text: 'rm -rf previews',
  request: { id: 'r1' },
} as unknown as Item;
let root: Root;
let host: HTMLElement;
const onDone = vi.fn();

const show = () =>
  act(async () => root.render(<ApprovalBar item={item} to="Clear previews" onDone={onDone} />));
const button = (name: string) =>
  [...host.querySelectorAll('button')].find((each) => each.textContent!.startsWith(name));
const press = (name: string) => act(async () => button(name)!.click());
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.mocked(approve)
    .mockReset()
    .mockResolvedValue(undefined as never);
  onDone.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await show();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetDeclinesForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('tells the thread of a decline only once it can no longer be taken back', async () => {
  await press('Decline');
  expect(host.textContent).toContain('Declined.');
  expect(document.activeElement).toBe(button('Undo'));
  await wait(UNDO_MS - 1);
  expect(approve).not.toHaveBeenCalled();
  await wait(1);
  expect(approve).toHaveBeenCalledExactlyOnceWith('t1', 'r1', false);
  expect(button('Undo')).toBeUndefined();
  expect(onDone).toHaveBeenCalledOnce();
});

it('leaves the thread waiting when a decline is undone', async () => {
  await press('Decline');
  await wait(2000);
  await press('Undo');
  await wait(UNDO_MS * 2);
  expect(approve).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button('Decline'));
  // Allowing still goes at once.
  await press('Allow once');
  expect(approve).toHaveBeenCalledExactlyOnceWith('t1', 'r1', true, false);
});

it('sends a decline on time from a card the user has left, and moves nothing then', async () => {
  await press('Decline');
  await act(async () => root.render(null));
  await wait(UNDO_MS);
  expect(approve).toHaveBeenCalledOnce();
  await show();
  expect(host.textContent).toContain('Declined.');
  expect(onDone).not.toHaveBeenCalled();
});

it('sends what still waits when the window goes away', async () => {
  await press('Decline');
  await act(async () => void window.dispatchEvent(new Event('pagehide')));
  await wait(UNDO_MS);
  expect(approve).toHaveBeenCalledOnce();
});

it('brings the buttons back when the decline does not land', async () => {
  vi.mocked(approve).mockRejectedValue(new Error('link dropped'));
  await press('Decline');
  await wait(UNDO_MS);
  expect(button('Decline')).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();
});
