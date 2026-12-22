// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import {
  nextWords,
  schedulesOf,
  whenWords,
  zoneWords,
  type Change,
} from '../src/next/data/schedules';
import { appStore } from '../src/next/data/store';
import { SchedulesPage } from '../src/next/pages/SchedulesPage';
import { timeOf } from '../src/next/ui/time';
import { report } from '../src/report';
import type { Schedule, Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/report', () => ({ report: vi.fn(), reportUnscoped: vi.fn() }));

const schedule = (id: string, fields: Partial<Schedule> = {}): Schedule => ({
  id,
  title: `Schedule ${id}`,
  prompt: `Do ${id}`,
  when: { times: ['09:00'] },
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  nextAt: '2099-01-02T09:00:00Z',
  createdAt: '2026-12-22T09:00:00Z',
  ...fields,
});
const thread = (id: string, schedules: Schedule[], fields: Partial<Thread> = {}) =>
  ({ id, title: `Thread ${id}`, placement: 'active', schedules, ...fields }) as Thread;

let root: Root;
let container: HTMLDivElement;
const show = (...threads: Thread[]) => react(async () => appStore.set({ threads }));
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((each) => each.textContent?.trim() === text);
const titles = () => [...container.querySelectorAll('.sch-m b')].map((each) => each.textContent);
const click = (target: Element | undefined | null) =>
  react(async () => (target as HTMLElement).click());

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(workflow).mockReset();
  vi.mocked(report).mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await react(async () => root.render(<SchedulesPage chief={undefined} />));
});
afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  appStore.set({ threads: [] });
  vi.unstubAllGlobals();
});

it('says when a schedule runs', () => {
  const nine = timeOf('2000-01-01T09:00:00');
  expect(whenWords({ times: ['09:00'] })).toBe(`Every day at ${nine}`);
  expect(whenWords({ times: ['09:00'], days: ['mon', 'tue', 'wed', 'thu', 'fri'] })).toBe(
    `Weekdays at ${nine}`,
  );
  expect(whenWords({ times: ['09:00'], days: ['mon', 'thu'] })).toBe(
    `Mondays and Thursdays at ${nine}`,
  );
  expect(whenWords({ times: ['09:00'], monthDay: 22 })).toBe(`Monthly on the 22nd at ${nine}`);
  expect(whenWords({ times: ['09:00'], monthDay: 12 })).toBe(`Monthly on the 12th at ${nine}`);
  expect(whenWords({ everyMinutes: 60 })).toBe('Every hour');
  expect(whenWords({ everyMinutes: 120 })).toBe('Every 2 hours');
  expect(whenWords({ everyMinutes: 90 })).toBe('Every 90 minutes');
  expect(whenWords({ times: ['09:00'], on: '2099-01-02' })).toBe('Once');
  expect(zoneWords('America/New_York', 'Europe/Berlin')).toBe('New York time');
  expect(zoneWords('Europe/Berlin', 'Europe/Berlin')).toBe('');
  const now = new Date(2026, 11, 22, 10);
  const at = (day: number) => new Date(2026, 11, day, 11).toISOString();
  expect(nextWords(at(22), now)).toMatch(/^Today /);
  expect(nextWords(at(23), now)).toMatch(/^Tomorrow /);
  expect(nextWords(new Date(2026, 11, 22, 9).toISOString(), now)).toBe('Now');
});

it('lists open threads’ schedules, the next first and paused ones last', () => {
  const list = schedulesOf([
    thread('a', [
      schedule('late'),
      schedule('off', { paused: true, nextAt: '2098-01-01T00:00:00Z' }),
    ]),
    thread('b', [schedule('soon', { nextAt: '2099-01-01T00:00:00Z' })]),
    thread('c', [schedule('closed')], { placement: 'retired' }),
  ]);
  expect(list.map((each) => each.schedule.id)).toEqual(['soon', 'late', 'off']);
  const gone = schedulesOf(
    [thread('a', [schedule('late')])],
    new Map<string, Change>([['late', 'remove']]),
  );
  expect(gone).toEqual([]);
});

it('shows a pause before the host answers, and keeps it until the row says so', async () => {
  let answer: () => void = () => {};
  vi.mocked(workflow).mockReturnValue(new Promise<void>((done) => (answer = done)));
  await show(thread('t', [schedule('s')]));
  await click(container.querySelector('.sch-r'));
  await click(button('Pause'));
  expect(container.querySelector('.sch-n')?.textContent).toBe('Paused');
  expect(workflow).toHaveBeenCalledWith('t', 'schedule', { op: 'pause', id: 's' });
  await react(async () => answer());
  expect(container.querySelector('.sch-n')?.textContent).toBe('Paused');
  await show(thread('t', [schedule('s', { paused: true })]));
  // The row has it now, so a resume from elsewhere shows.
  await show(thread('t', [schedule('s')]));
  expect(container.querySelector('.sch-n')?.textContent).not.toBe('Paused');
});

it('asks before removing, and brings back one its host refused to remove', async () => {
  vi.mocked(workflow).mockRejectedValue(new Error('update River Pilot there'));
  await show(thread('t', [schedule('s')]));
  await click(container.querySelector('.sch-r'));
  await click(button('Remove'));
  expect(workflow).not.toHaveBeenCalled();
  await click(button('Remove'));
  expect(titles()).toEqual(['Schedule s']);
  expect(report).toHaveBeenCalledWith(expect.any(Error), 't');
});
