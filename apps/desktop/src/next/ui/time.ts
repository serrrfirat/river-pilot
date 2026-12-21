/** Times as the new app says them. */

// One formatter for every clock time: making one per call costs a long conversation each render.
let clock: Intl.DateTimeFormat | undefined;

/** The clock time of `at`, as this machine writes it. */
export function timeOf(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  clock ??= new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  return clock.format(date);
}

/** Today, Yesterday, a weekday this week, else the date. */
export function dayLabel(at: string, now = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const start = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  });
}

/** How long ago `at` was, in a few words: "just now", "4m ago", "yesterday". */
export function ago(at: string, now = Date.now()): string {
  const then = Date.parse(at);
  if (!Number.isFinite(then)) return '';
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/** When something last changed, briefly: the time today, the day this week, else "Dec 14". */
export function whenOf(at: string, now = new Date()): string {
  const day = dayLabel(at, now);
  if (day === 'Today') return timeOf(at);
  const date = new Date(at);
  if (!day || now.getTime() - date.getTime() < 6 * 86_400_000) return day;
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  });
}

/** When something began, to follow "since": a time today, else the day. */
export function since(at: string): string {
  const day = dayLabel(at);
  return day === 'Today' ? timeOf(at) : day === 'Yesterday' ? 'yesterday' : day;
}
