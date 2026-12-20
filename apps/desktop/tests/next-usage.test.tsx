// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend, workflow } from '../src/api';
import { appStore } from '../src/next/data/store';
import { UsagePage } from '../src/next/settings/UsagePage';
import {
  forgetUsage,
  modelUsage,
  paceOf,
  paceWords,
  subscriptionsOf,
  windowOfTrack,
  type LimitWindow,
} from '../src/next/settings/usage';
import { usageAnalytics, usageProviders } from '../src/lab/fixtures/usage';
import type { AnalyticsSeries, LimitTrack } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ backend: vi.fn(), act: vi.fn(), workflow: vi.fn() }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-20T12:00:00Z');

const week = (used: number, resetsIn: number): LimitWindow => ({
  key: 'w',
  label: 'Weekly',
  used,
  resetsAt: NOW + resetsIn,
  windowMs: 7 * DAY,
  checkedAt: NOW - 60_000,
  points: [],
});

it('carries the pace since the window began on to its reset', () => {
  // Half the week gone, a quarter used: about half by the reset.
  const steady = paceOf(week(25, 3.5 * DAY), NOW);
  expect(steady.state).toBe('under');
  expect(steady.elapsed).toBeCloseTo(0.5);
  expect(steady.projected).toBeCloseTo(50);

  // Two days gone, 40% used: it runs out a day before the reset.
  const fast = paceOf(week(40, 5 * DAY), NOW);
  expect(fast.state).toBe('over');
  expect(fast.runsOutAt).toBe(NOW + 3 * DAY);
  expect(paceWords(week(40, 5 * DAY), fast, NOW)).toContain('2 days before it resets');

  expect(paceOf(week(85, 0.5 * DAY), NOW).state).toBe('close');
  expect(paceOf(week(100, DAY), NOW).state).toBe('out');
  // Minutes into a week say nothing of where it is heading.
  expect(paceOf(week(1, 7 * DAY - 5 * 60_000), NOW).state).toBe('early');
});

it('reads a limit track as the window it stands in now', () => {
  const resets = NOW + 2 * HOUR;
  const track: LimitTrack = {
    host: 'mac',
    provider: 'chatgpt',
    providerName: 'ChatGPT',
    limit: 'codex/primary',
    windowMinutes: 300,
    points: [
      [NOW - 6 * HOUR, 80, NOW - HOUR * 4],
      [NOW - 2 * HOUR, 10, resets],
      [NOW - HOUR, 30, resets],
    ],
  };
  const now = windowOfTrack(track, NOW)!;
  expect(now.label).toBe('5-hour');
  expect(now.used).toBe(30);
  // Only the current window's readings.
  expect(now.points).toEqual([
    [NOW - 2 * HOUR, 10],
    [NOW - HOUR, 30],
  ]);
  // Once it reset, it starts again from nothing.
  const later = windowOfTrack(track, resets + HOUR)!;
  expect(later.used).toBe(0);
  expect(later.resetsAt).toBe(resets + 5 * HOUR);
});

it('lists plans with readings first, and a configured one still waiting', () => {
  const subscriptions = subscriptionsOf(
    [
      {
        host: 'mac',
        provider: 'chatgpt',
        providerName: 'ChatGPT',
        limit: 'codex/secondary',
        windowMinutes: 10_080,
        points: [[NOW, 12, NOW + DAY]],
      },
    ],
    [],
    usageProviders,
    NOW,
  );
  expect(subscriptions.map((each) => [each.name, each.windows.length])).toEqual([
    ['ChatGPT', 1],
    ['Claude Code', 0],
  ]);
  expect(subscriptions[0].windows[0].label).toBe('Weekly');
  expect(subscriptions[1].waiting).toContain('Claude Code');
});

it('adds up each model’s tokens, buckets and projects', () => {
  const series = {
    from: new Date(NOW - 2 * HOUR).toISOString(),
    to: new Date(NOW).toISOString(),
    bucket: 3_600,
    count: 2,
    groups: [
      {
        warp: null,
        subagent: false,
        sampling: [0, 0],
        input: [100, 50],
        cachedInput: [300, 0],
        cacheWrite: [0, 0],
        output: [10, 40],
      },
    ],
    peaks: { all: [], topLevel: [], subagent: [] },
    today: { topLevel: { tokens: 0, seconds: 0 }, subagent: { tokens: 0, seconds: 0 } },
    inFlight: { topLevel: 0, subagent: 0 },
    latency: {
      summaryGamma: 1.02,
      bucketGamma: 1.05,
      summary: [
        cell('gpt', 'high', { input: 100, cachedInput: 300, cacheWrite: 0, output: 10 }, 2),
        cell('gpt', 'low', { input: 30, cachedInput: 0, cacheWrite: 0, output: 20 }, 1),
        cell('sonnet', undefined, { input: 20, cachedInput: 0, cacheWrite: 0, output: 20 }, 1),
      ],
      buckets: [
        { bucket: 0, cell: 0, tokens: 410 },
        { bucket: 1, cell: 1, tokens: 50 },
        { bucket: 1, cell: 2, tokens: 40 },
      ],
      uses: [
        { cell: 0, warp: 'w1', n: 2, tokens: 410 },
        { cell: 1, warp: 'w2', n: 1, tokens: 50 },
        { cell: 2, warp: 'w1', n: 1, tokens: 40 },
      ],
    },
  } as AnalyticsSeries;
  const usage = modelUsage(series);
  expect(usage.total).toBe(500);
  expect(usage.calls).toBe(4);
  expect(usage.models.map((model) => [model.model, model.tokens, model.calls])).toEqual([
    ['gpt', 460, 3],
    ['sonnet', 40, 1],
  ]);
  expect(usage.models[0].buckets).toEqual([410, 50]);
  expect(usage.models[0].uses).toEqual([
    { warp: 'w1', tokens: 410, calls: 2 },
    { warp: 'w2', tokens: 50, calls: 1 },
  ]);
  expect(usage.projects.map((project) => [project.warp, project.tokens])).toEqual([
    ['w1', 450],
    ['w2', 50],
  ]);
  expect(usage.cachedShare).toBeCloseTo(300 / 450);
});

function cell(
  model: string,
  effort: string | undefined,
  tokens: { input: number; cachedInput: number; cacheWrite: number; output: number },
  n: number,
) {
  return {
    host: 'mac',
    provider: 'chatgpt',
    providerName: 'ChatGPT',
    route: 'direct' as const,
    model,
    effort,
    subagent: false,
    n,
    tokens,
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  forgetUsage();
  vi.mocked(backend)
    .mockReset()
    .mockImplementation(async (method: string) =>
      method === 'provider_limits' ? { accounts: [], limits: [] } : null,
    );
  vi.mocked(workflow)
    .mockReset()
    .mockImplementation(async (_thread: string, _operation: string, input?: unknown) =>
      usageAnalytics(input as Parameters<typeof usageAnalytics>[0]),
    );
  appStore.set({
    config: { ...appStore.get().config, providers: usageProviders },
    warps: [{ id: 'warp-payments', name: 'Payments', color: 0 }],
  });
  container = document.createElement('div');
  container.className = 'rp';
  document.body.append(container);
  root = createRoot(container);
  await react(async () => root.render(<UsagePage />));
});

afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('shows each plan’s windows with where its pace leads, and the models with what they did', async () => {
  const asked = vi
    .mocked(workflow)
    .mock.calls.map(([, operation, input]) => [
      operation,
      (input as { limits: boolean; bucket: number }).limits,
      (input as { bucket: number }).bucket,
    ]);
  // The limit readings, the month the colours come from, and the week shown.
  expect(asked).toEqual([
    ['analytics', true, 3_600],
    ['analytics', false, 86_400],
    ['analytics', false, 86_400],
  ]);
  const plans = [...container.querySelectorAll('.us-plan')];
  expect(plans.map((plan) => plan.querySelector('header b')?.textContent)).toEqual([
    'ChatGPT',
    'Claude Code',
  ]);
  const meters = plans[0].querySelectorAll('[role="meter"]');
  expect([...meters].map((meter) => meter.getAttribute('aria-label'))).toEqual([
    '5-hour limit',
    'Weekly limit',
  ]);
  expect(plans[0].querySelector('.us-burn')).not.toBeNull();
  expect(container.querySelector('.us-sum')?.textContent).toContain('in the last 7 days');
  const rows = [...container.querySelectorAll('.us-rows .us-row')];
  expect(rows[0].textContent).toContain('gpt-6.2-sol');
  expect(rows[0].textContent).toContain('For Payments 48%');

  // The span is kept, and the page reads it at once.
  const day = [...container.querySelectorAll('button')].find(
    (each) => each.textContent === '24 hours',
  )!;
  await react(async () => day.click());
  expect(localStorage.getItem('river-pilot-next-usage-span')).toBe('day');
  expect(container.querySelector('.us-sum')?.textContent).toContain('in the last 24 hours');

  const projects = [...container.querySelectorAll('button')].find(
    (each) => each.textContent === 'By project',
  )!;
  await react(async () => projects.click());
  expect(container.querySelector('.us-rows')?.getAttribute('aria-label')).toBe('Tokens by project');
  expect(container.querySelector('.us-rows .us-row')?.textContent).toContain('Payments');
});
