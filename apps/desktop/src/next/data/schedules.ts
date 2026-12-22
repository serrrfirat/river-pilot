import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { workflow } from '../../api';
import { report } from '../../report';
import type { Schedule, ScheduleWhen, Thread } from '../../types';
import { dayLabel, timeOf } from '../ui/time';
import { useApp } from './store';

/**
 * Work the user's threads start by themselves at set times. A schedule is part of its thread's
 * row, so the ones on every linked computer are here without asking for them; only the thread's
 * own computer changes one, and `workflow` passes a change on to it.
 */
export interface Scheduled {
  thread: Thread;
  schedule: Schedule;
  /** A change on its way to the thread's computer, shown as done meanwhile. */
  pending?: Change;
}

export type Change = 'pause' | 'resume' | 'remove' | 'run';

let changes: ReadonlyMap<string, Change> = new Map();
const listeners = new Set<() => void>();

function setChange(id: string, change: Change | undefined) {
  const next = new Map(changes);
  if (change) next.set(id, change);
  else next.delete(id);
  changes = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const snapshot = () => changes;

/** Pauses, resumes, removes or runs a schedule: shown at once, taken back if its computer refuses. */
export async function changeSchedule(
  { thread, schedule }: Pick<Scheduled, 'thread' | 'schedule'>,
  change: Change,
): Promise<void> {
  if (changes.has(schedule.id)) return;
  setChange(schedule.id, change);
  try {
    await workflow(thread.id, 'schedule', { op: change, id: schedule.id });
    // A run leaves nothing on the schedule to wait for; the rest hold until the row says so.
    if (change === 'run') setChange(schedule.id, undefined);
  } catch (error) {
    setChange(schedule.id, undefined);
    report(error, thread.id);
  }
}

/** Whether the row already shows `change`. */
const settled = (schedule: Schedule | undefined, change: Change) =>
  change === 'remove'
    ? !schedule
    : change === 'run'
      ? false
      : !schedule || !!schedule.paused === (change === 'pause');

/** Every schedule of the threads that are open: the next to run first, paused ones last. */
export function schedulesOf(
  threads: readonly Thread[],
  pending: ReadonlyMap<string, Change> = new Map(),
): Scheduled[] {
  const found: Scheduled[] = [];
  for (const thread of threads) {
    if (!thread.schedules?.length || thread.placement === 'retired' || thread.deleted) continue;
    for (const schedule of thread.schedules) {
      const change = pending.get(schedule.id);
      if (change === 'remove') continue;
      const paused = change === 'pause' ? true : change === 'resume' ? false : !!schedule.paused;
      found.push({ thread, schedule: { ...schedule, paused }, pending: change });
    }
  }
  return found.sort(
    (a, b) =>
      Number(!!a.schedule.paused) - Number(!!b.schedule.paused) ||
      a.schedule.nextAt.localeCompare(b.schedule.nextAt) ||
      a.schedule.id.localeCompare(b.schedule.id),
  );
}

export function useSchedules(): Scheduled[] {
  const threads = useApp((state) => state.threads);
  const pending = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    if (!pending.size) return;
    const held = new Map(
      threads.flatMap((thread) => (thread.schedules ?? []).map((each) => [each.id, each])),
    );
    for (const [id, change] of pending) if (settled(held.get(id), change)) setChange(id, undefined);
  }, [threads, pending]);
  return useMemo(() => schedulesOf(threads, pending), [threads, pending]);
}

const DAYS = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
} as const;

const and = (parts: readonly string[]) =>
  parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');

/** A saved `HH:MM` as this machine writes times. */
const clockWords = (time: string) => timeOf(`2000-01-01T${time}:00`) || time;

const nth = (day: number) => {
  const teen = day > 10 && day < 14;
  return `${day}${(!teen && { 1: 'st', 2: 'nd', 3: 'rd' }[day % 10]) || 'th'}`;
};

/** When it runs, in words: "Weekdays at 09:00", "Every 2 hours", "Once". */
export function whenWords(when: ScheduleWhen): string {
  const { everyMinutes: minutes, times = [], days = [] } = when;
  if (minutes) {
    if (minutes === 60) return 'Every hour';
    return minutes % 60 ? `Every ${minutes} minutes` : `Every ${minutes / 60} hours`;
  }
  // The row says the day and time it runs next, which for one run is all there is.
  if (when.on) return 'Once';
  const at = ` at ${and(times.map(clockWords))}`;
  if (when.monthDay) return `Monthly on the ${nth(when.monthDay)}${at}`;
  if (!days.length || days.length === 7) return `Every day${at}`;
  const set = days.join();
  if (set === 'mon,tue,wed,thu,fri') return `Weekdays${at}`;
  if (set === 'sat,sun') return `Weekends${at}`;
  return `${and(days.map((day) => `${DAYS[day]}s`))}${at}`;
}

/** The place a time zone is named after, when it is not the one this computer is in. */
export function zoneWords(
  timezone: string,
  own = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (!timezone || timezone === own) return '';
  return `${(timezone.split('/').at(-1) ?? timezone).replace(/_/g, ' ')} time`;
}

/** The day and time of the next run here: "Today 14:00", "Tomorrow 09:00", "Jan 4 09:00". */
export function nextWords(at: string, now = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  if (date.getTime() <= now.getTime()) return 'Now';
  const start = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(date) - start(now)) / 86_400_000);
  const day =
    days === 0
      ? 'Today'
      : days === 1
        ? 'Tomorrow'
        : date.toLocaleDateString(
            undefined,
            days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'short' },
          );
  return `${day} ${timeOf(at)}`;
}

/** When it last ran: "today 09:00", "yesterday 09:00", "Monday 09:00". */
export function lastWords(at: string, now = new Date()): string {
  const day = dayLabel(at, now);
  return `${day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : day} at ${timeOf(at)}`;
}
