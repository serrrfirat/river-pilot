import { useEffect, useState, useSyncExternalStore } from 'react';
import { workflow } from '../../api';
import { analyticsQuery } from '../../analyticsSeries';
import { reportUnscoped } from '../../report';
import type {
  AnalyticsSeries,
  LimitTrack,
  ProviderConfig,
  ProviderLimits,
  Warp,
} from '../../types';

/**
 * Settings › Usage: how much of each subscription is used and where it is
 * heading, and what each model's tokens went to. Read from the daemon's
 * `analytics` series (`latency` for the models, `limits` for the readings
 * each subscription's answers carried) and the hosted sign-ins' own meters.
 */

export type UsageSpan = 'day' | 'week' | 'month';

/** The spans the page offers, with how each says itself. */
export const USAGE_SPANS: readonly (readonly [UsageSpan, string, string])[] = [
  ['day', '24 hours', 'the last 24 hours'],
  ['week', '7 days', 'the last 7 days'],
  ['month', '30 days', 'the last 30 days'],
];

const SPAN_DAYS: Record<UsageSpan, number> = { day: 1, week: 7, month: 30 };

/** How often an open page reads again. */
const REFRESH_MS = 60_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The query for each read: a span's models, or the last week's limit readings. */
function queryOf(kind: UsageSpan | 'limits', now: number) {
  const base =
    kind === 'day'
      ? analyticsQuery('24h', 3_600, now)
      : kind === 'week'
        ? analyticsQuery('7d', 86_400, now)
        : kind === 'month'
          ? analyticsQuery('30d', 86_400, now)
          : analyticsQuery('7d', 3_600, now);
  return { ...base, hosts: true, latency: true, limits: kind === 'limits' };
}

/** Each read's last answer, kept while the window lives, so the page opens on it at once. */
const cache = new Map<string, AnalyticsSeries>();
const listeners = new Set<() => void>();
let version = 0;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const changed = () => {
  version++;
  for (const listener of listeners) listener();
};

/** Reads `kinds` now and every minute while mounted; answers what is cached meanwhile. */
export function useUsageSeries(kinds: readonly (UsageSpan | 'limits')[]) {
  useSyncExternalStore(subscribe, () => version);
  const [failed, setFailed] = useState(false);
  const key = kinds.join();
  useEffect(() => {
    let stopped = false;
    const load = () => {
      const now = Date.now();
      for (const kind of key.split(',') as (UsageSpan | 'limits')[]) {
        workflow<AnalyticsSeries>('', 'analytics', queryOf(kind, now)).then(
          (series) => {
            if (stopped) return;
            cache.set(kind, series);
            setFailed(false);
            changed();
          },
          (error: unknown) => {
            if (stopped) return;
            setFailed(true);
            reportUnscoped(error);
          },
        );
      }
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [key]);
  return {
    series: Object.fromEntries(kinds.map((kind) => [kind, cache.get(kind)])) as Partial<
      Record<UsageSpan | 'limits', AnalyticsSeries>
    >,
    failed,
  };
}

/** Forgets every read, for tests. */
export function forgetUsage() {
  cache.clear();
  changed();
}

// ---------------------------------------------------------------------------
// Subscriptions

/** One limit window of a subscription, as last read. */
export interface LimitWindow {
  key: string;
  label: string;
  /** Percent of the window's allowance used, 0 to 100. */
  used: number;
  /** When the window resets (epoch ms), when known. */
  resetsAt: number | null;
  /** How long the window is, when known. */
  windowMs: number | null;
  /** When it was read. */
  checkedAt: number;
  /** The readings inside the current window, oldest first: `[at, used]`. */
  points: [number, number][];
}

/** A subscription: a provider whose answers report how much of its plan is used. */
export interface Subscription {
  provider: string;
  name: string;
  windows: LimitWindow[];
  /** Why it shows no reading yet, when it has none. */
  waiting?: string;
}

/** A window's length as people say it. */
export function windowLabel(minutes: number | null | undefined, limit = ''): string {
  const model = /\/7d_(\w+)$/.exec(limit)?.[1];
  const tail = model ? ` · ${model.charAt(0).toUpperCase()}${model.slice(1)}` : '';
  if (!minutes) return limit.endsWith('/5h') ? '5-hour' : `Usage${tail}`;
  if (minutes === 10_080) return `Weekly${tail}`;
  if (minutes >= 40_320 && minutes <= 44_640) return `Monthly${tail}`;
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day${tail}`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour${tail}`;
  return `${minutes}-minute${tail}`;
}

/** A limit track as the window it stands in now. */
export function windowOfTrack(track: LimitTrack, now: number): LimitWindow | null {
  const last = track.points.at(-1);
  if (!last) return null;
  const [checkedAt, used, resets] = last;
  const windowMs = track.windowMinutes ? track.windowMinutes * MINUTE : null;
  const resetsAt = resets > 0 ? resets : null;
  // A window that reset since its last reading starts again from nothing.
  const over = resetsAt !== null && resetsAt <= now;
  const nextReset =
    over && windowMs ? resetsAt + Math.ceil((now - resetsAt) / windowMs) * windowMs : resetsAt;
  return {
    key: `${track.host}:${track.provider}:${track.limit}`,
    label: windowLabel(track.windowMinutes, track.limit),
    used: over ? 0 : used,
    resetsAt: over && !windowMs ? null : nextReset,
    windowMs,
    checkedAt,
    points: over
      ? []
      : track.points
          .filter(([, , each]) => resetsAt === null || Math.abs(each - resetsAt) <= MINUTE)
          .map(([at, value]) => [at, value]),
  };
}

/** A hosted sign-in's own meters, as windows. */
export function windowsOfLimits(limits: ProviderLimits): LimitWindow[] {
  const checkedAt = limits.checkedAt ? Date.parse(limits.checkedAt) : Date.now();
  const windows = [...limits.windows, ...(limits.pools ?? []).flatMap((pool) => pool.windows)];
  return windows.map((window, index) => {
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : null;
    return {
      key: `${limits.account}:${window.id}:${index}`,
      label:
        window.label.trim() ||
        windowLabel(window.windowSeconds ? window.windowSeconds / 60 : null, window.id),
      used: Math.max(0, Math.min(100, window.usedPercent)),
      resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
      windowMs: window.windowSeconds ? window.windowSeconds * 1_000 : null,
      checkedAt,
      points: [[checkedAt, window.usedPercent]],
    };
  });
}

/** Providers that run on a plan the user pays for by the month. */
export function isSubscription(provider: ProviderConfig): boolean {
  return (
    provider.preset === 'chatgpt' ||
    provider.preset === 'claude-code' ||
    provider.api === 'claude-code' ||
    provider.credential === 'session:chatgpt'
  );
}

/** Every subscription: those with readings, then configured ones still waiting for one. */
export function subscriptionsOf(
  tracks: readonly LimitTrack[],
  hosted: readonly ProviderLimits[],
  providers: readonly ProviderConfig[],
  now: number,
): Subscription[] {
  const byProvider = new Map<string, Subscription>();
  for (const track of tracks) {
    const window = windowOfTrack(track, now);
    if (!window) continue;
    const entry = byProvider.get(track.provider) ?? {
      provider: track.provider,
      name: track.providerName || track.provider,
      windows: [],
    };
    entry.windows.push(window);
    byProvider.set(track.provider, entry);
  }
  for (const limits of hosted) {
    const windows = windowsOfLimits(limits);
    if (windows.length && !byProvider.has(limits.account))
      byProvider.set(limits.account, { provider: limits.account, name: limits.name, windows });
  }
  for (const provider of providers) {
    if (!isSubscription(provider) || byProvider.has(provider.id)) continue;
    const claude = provider.api === 'claude-code' || provider.preset === 'claude-code';
    byProvider.set(provider.id, {
      provider: provider.id,
      name: provider.name || provider.id,
      windows: [],
      waiting: claude
        ? 'Claude Code says how much of your plan is used once a thread on it nears a limit. Nothing yet this week.'
        : 'Shows after the next reply on it. Nothing used this week yet.',
    });
  }
  for (const entry of byProvider.values())
    entry.windows.sort(
      (a, b) => (a.windowMs ?? Number.MAX_SAFE_INTEGER) - (b.windowMs ?? Number.MAX_SAFE_INTEGER),
    );
  return [...byProvider.values()].sort(
    (a, b) => Number(b.windows.length > 0) - Number(a.windows.length > 0),
  );
}

export type PaceState = 'early' | 'under' | 'close' | 'over' | 'out' | 'unknown';

/** Where a window is heading if use keeps on as it has since the window began. */
export interface Pace {
  state: PaceState;
  /** How much of the window has gone by, 0 to 1, when known. */
  elapsed: number | null;
  /** Percent used by the reset at this pace, when known. */
  projected: number | null;
  /** When the allowance runs out at this pace, before the reset. */
  runsOutAt: number | null;
}

/** The pace a window is used at: what it would reach by its reset, and when it would run out. */
export function paceOf(window: LimitWindow, now: number): Pace {
  if (window.used >= 100)
    return { state: 'out', elapsed: null, projected: 100, runsOutAt: window.checkedAt };
  if (window.resetsAt === null || window.windowMs === null)
    return { state: 'unknown', elapsed: null, projected: null, runsOutAt: null };
  const start = window.resetsAt - window.windowMs;
  const gone = Math.max(0, Math.min(window.windowMs, now - start));
  const elapsed = gone / window.windowMs;
  // Too little of the window has gone by to say where it is heading.
  if (gone < Math.max(10 * MINUTE, window.windowMs * 0.03))
    return { state: 'early', elapsed, projected: null, runsOutAt: null };
  const rate = window.used / gone;
  const left = Math.max(0, window.resetsAt - now);
  const projected = window.used + rate * left;
  if (projected >= 100 && rate > 0) {
    const runsOutAt = now + (100 - window.used) / rate;
    return { state: 'over', elapsed, projected, runsOutAt };
  }
  return { state: projected >= 80 ? 'close' : 'under', elapsed, projected, runsOutAt: null };
}

/** A span of time as people say it: "3h 12m", "2 days 4h", "40m". */
export function spanWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  const word = days === 1 ? 'day' : 'days';
  return restHours ? `${days} ${word} ${restHours}h` : `${days} ${word}`;
}

/** A moment as people say it: "14:20" today, "Thu 14:20" this week, "Jan 4" after. */
export function whenWords(at: number, now: number): string {
  const date = new Date(at);
  const time = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  if (sameDay) return time;
  if (Math.abs(at - now) < 6 * DAY)
    return `${new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date)} ${time}`;
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
}

/** What a pace means, in a sentence. */
export function paceWords(window: LimitWindow, pace: Pace, now: number): string {
  switch (pace.state) {
    case 'out':
      return window.resetsAt
        ? `Used up. It comes back in ${spanWords(window.resetsAt - now)}.`
        : 'Used up.';
    case 'over':
      return `At this pace it runs out ${whenWords(pace.runsOutAt!, now)}, ${spanWords(
        window.resetsAt! - pace.runsOutAt!,
      )} before it resets.`;
    case 'close':
      return `At this pace you end near ${Math.round(pace.projected!)}% when it resets. Close, but it lasts.`;
    case 'under':
      return `At this pace you end near ${Math.round(pace.projected!)}% when it resets.`;
    case 'early':
      return 'Too early in this window to tell where it is heading.';
    default:
      return 'It did not say when it resets.';
  }
}

// ---------------------------------------------------------------------------
// Models

export interface ModelShare {
  /** The model as its calls named it. */
  model: string;
  /** The providers that served it. */
  providers: string[];
  tokens: number;
  input: number;
  cached: number;
  output: number;
  calls: number;
  /** Tokens per bucket of the series. */
  buckets: number[];
  /** What it was used for: tokens and calls per project, most first. */
  uses: { warp: string | null; tokens: number; calls: number }[];
}

export interface ModelUsage {
  models: ModelShare[];
  /** Every token in the span, models' or not. */
  total: number;
  calls: number;
  /** Tokens read from a cache, of all input. */
  cachedShare: number;
  /** Tokens per bucket, all models. */
  buckets: number[];
  /** Each bucket's start (epoch ms). */
  starts: number[];
  bucketMs: number;
  /** Tokens per project, most first, with each project's models. */
  projects: { warp: string | null; tokens: number; calls: number; models: [string, number][] }[];
}

const sum = (values: readonly number[] | undefined) =>
  (values ?? []).reduce((total, value) => total + value, 0);

/** The span's tokens by model, by project, and by bucket. */
export function modelUsage(series: AnalyticsSeries): ModelUsage {
  const count = series.count;
  const from = Date.parse(series.from);
  const bucketMs = series.bucket * 1_000;
  const starts = Array.from({ length: count }, (_, index) => from + index * bucketMs);
  const buckets = Array.from({ length: count }, () => 0);
  let total = 0;
  let input = 0;
  let cached = 0;
  for (const group of series.groups) {
    for (let index = 0; index < count; index++) {
      const tokens =
        (group.input[index] ?? 0) +
        (group.cachedInput[index] ?? 0) +
        (group.cacheWrite[index] ?? 0) +
        (group.output[index] ?? 0);
      buckets[index] += tokens;
      total += tokens;
    }
    input += sum(group.input) + sum(group.cachedInput) + sum(group.cacheWrite);
    cached += sum(group.cachedInput);
  }
  const latency = series.latency;
  const byModel = new Map<string, ModelShare>();
  const cellModel: ModelShare[] = [];
  for (const cell of latency?.summary ?? []) {
    let entry = byModel.get(cell.model);
    if (!entry) {
      entry = {
        model: cell.model,
        providers: [],
        tokens: 0,
        input: 0,
        cached: 0,
        output: 0,
        calls: 0,
        buckets: Array.from({ length: count }, () => 0),
        uses: [],
      };
      byModel.set(cell.model, entry);
    }
    const name = cell.providerName || cell.provider;
    if (name && !entry.providers.includes(name)) entry.providers.push(name);
    const tokens = cell.tokens;
    if (tokens) {
      entry.input += tokens.input + tokens.cacheWrite;
      entry.cached += tokens.cachedInput;
      entry.output += tokens.output;
      entry.tokens += tokens.input + tokens.cachedInput + tokens.cacheWrite + tokens.output;
    }
    entry.calls += cell.n;
    cellModel.push(entry);
  }
  for (const bucket of latency?.buckets ?? []) {
    const entry = cellModel[bucket.cell];
    if (entry && bucket.bucket < count) entry.buckets[bucket.bucket] += bucket.tokens ?? 0;
  }
  const projects = new Map<
    string,
    { warp: string | null; tokens: number; calls: number; models: Map<string, number> }
  >();
  for (const used of latency?.uses ?? []) {
    const entry = cellModel[used.cell];
    if (!entry) continue;
    const there = entry.uses.find((each) => each.warp === used.warp);
    if (there) {
      there.tokens += used.tokens;
      there.calls += used.n;
    } else entry.uses.push({ warp: used.warp, tokens: used.tokens, calls: used.n });
    const key = used.warp ?? '';
    const project = projects.get(key) ?? {
      warp: used.warp,
      tokens: 0,
      calls: 0,
      models: new Map<string, number>(),
    };
    project.tokens += used.tokens;
    project.calls += used.n;
    project.models.set(entry.model, (project.models.get(entry.model) ?? 0) + used.tokens);
    projects.set(key, project);
  }
  const models = [...byModel.values()]
    .filter((entry) => entry.tokens > 0 || entry.calls > 0)
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
  for (const entry of models) entry.uses.sort((a, b) => b.tokens - a.tokens);
  return {
    models,
    total: Math.max(total, sum(models.map((entry) => entry.tokens))),
    calls: sum(models.map((entry) => entry.calls)),
    cachedShare: input > 0 ? cached / input : 0,
    buckets,
    starts,
    bucketMs,
    projects: [...projects.values()]
      .map((project) => ({
        warp: project.warp,
        tokens: project.tokens,
        calls: project.calls,
        models: [...project.models.entries()].sort((a, b) => b[1] - a[1]),
      }))
      .sort((a, b) => b.tokens - a.tokens),
  };
}

/** How many models get their own colour; the rest are "Other models". */
export const MODEL_SLOTS = 6;

/**
 * Each model's colour slot, by its rank over the last 30 days, so a model
 * keeps its colour whichever span is shown.
 */
export function modelSlots(reference: ModelUsage | null, shown: ModelUsage | null) {
  const order = [
    ...(reference?.models ?? []).map((entry) => entry.model),
    ...(shown?.models ?? []).map((entry) => entry.model),
  ];
  const slots = new Map<string, number>();
  for (const model of order) {
    if (slots.size >= MODEL_SLOTS) break;
    if (!slots.has(model)) slots.set(model, slots.size);
  }
  return slots;
}

/** The span's tokens carried on to 30 days at the same daily rate. */
export function monthAtThisRate(usage: ModelUsage, span: UsageSpan) {
  return (usage.total / SPAN_DAYS[span]) * 30;
}

/** A project's name, or what to call threads in none. */
export function projectName(warp: string | null, warps: readonly Warp[]) {
  if (!warp) return 'Not in a project';
  return warps.find((each) => each.id === warp)?.name ?? 'A closed project';
}

/** A count as people read it: 1.2M, 340k, 812. */
export function compact(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(value >= 1e10 ? 0 : 1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(value));
}
