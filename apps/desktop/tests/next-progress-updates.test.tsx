// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act as call } from '../src/api';
import { appStore } from '../src/next/data/store';
import { SettingsPanel } from '../src/next/settings/SettingsPanel';
import type { Config } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(async () => undefined),
  backend: vi.fn(),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.0.0') }));

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let saved: Config;

const show = (progressUpdates: Config['progressUpdates']) =>
  act(async () => {
    appStore.set({ config: { ...saved, progressUpdates } });
    root.render(<SettingsPanel page="general" />);
  });
const row = () => host.querySelector('[data-setting="progress"]');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  saved = appStore.get().config;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  appStore.set({ config: saved });
  vi.unstubAllGlobals();
});

it('chooses how often the Chief says how the work goes', async () => {
  await show({ everyMinutes: 15 });
  const select = row()!.querySelector('select')!;
  expect(select.selectedOptions[0].textContent).toBe('Every 15 minutes');
  expect([...select.options].map((option) => option.textContent)).toEqual([
    'Every 15 minutes',
    'Every 30 minutes',
    'Every hour',
    'Only results and questions',
  ]);
  await act(async () => {
    select.value = '0';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(vi.mocked(call)).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'set_config',
      patch: { progressUpdates: { everyMinutes: 0 } },
    }),
  );
});

it('shows a time set by hand, and nothing on a host that never asks', async () => {
  await show({ everyMinutes: 20 });
  expect(row()!.querySelector('select')!.selectedOptions[0].textContent).toBe('Every 20 minutes');
  await show(undefined);
  expect(row()).toBeNull();
});
