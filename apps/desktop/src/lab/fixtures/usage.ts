import type { AnalyticsSeries, LimitTrack, ProviderConfig } from '../../types';

/**
 * Settings › Usage in the lab: a ChatGPT plan and Claude Code, both read
 * from their replies, and a month of model calls across four projects.
 * ChatGPT's week runs out before it resets; Claude Code's lasts.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The subscriptions the scene's config names beside the recording's providers. */
export const usageProviders: ProviderConfig[] = [
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    auth: 'bearer',
    credential: 'session:chatgpt',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    preset: 'claude-code',
    api: 'claude-code' as ProviderConfig['api'],
    baseUrl: 'claude',
    credential: 'none',
  },
];

/** Models, their providers, and how much of the work each does. */
const MODELS: [string, string, string, number][] = [
  ['gpt-6.2-sol', 'chatgpt', 'ChatGPT', 0.46],
  ['claude-sonnet-4-5', 'claude-code', 'Claude Code', 0.27],
  ['gpt-5.5-mini', 'chatgpt', 'ChatGPT', 0.12],
  ['claude-opus-4-6', 'claude-code', 'Claude Code', 0.09],
  ['claude-haiku-4-5', 'claude-code', 'Claude Code', 0.04],
  ['kimi-3.1-pro', 'example', 'Example', 0.02],
];

/** Which projects each model works for, as shares of its tokens. */
const WORK: Record<string, [string | null, number][]> = {
  'gpt-6.2-sol': [
    ['warp-payments', 0.48],
    ['warp-search', 0.3],
    ['warp-infra', 0.14],
    [null, 0.08],
  ],
  'claude-sonnet-4-5': [
    ['warp-mobile', 0.62],
    ['warp-payments', 0.38],
  ],
  'gpt-5.5-mini': [
    ['warp-search', 0.7],
    [null, 0.3],
  ],
  'claude-opus-4-6': [['warp-infra', 1]],
  'claude-haiku-4-5': [
    ['warp-mobile', 0.5],
    ['warp-search', 0.5],
  ],
  'kimi-3.1-pro': [[null, 1]],
};

/** More by day than by night, less at weekends, never quite the same. */
function level(at: number, seed: number) {
  const date = new Date(at);
  const hour = date.getHours() + date.getMinutes() / 60;
  const day = 0.15 + 0.85 * Math.max(0, Math.sin(((hour - 8) / 13) * Math.PI));
  const weekend = date.getDay() === 0 || date.getDay() === 6 ? 0.35 : 1;
  return day * weekend * (0.75 + 0.25 * Math.sin(at / 7_700_000 + seed));
}

/** Tokens a model used from `from` for `ms`, summed over hours. */
function tokensIn(from: number, ms: number, share: number, seed: number) {
  let total = 0;
  for (let at = from; at < from + ms; at += HOUR / 2)
    total += level(at, seed) * share * 1_400_000 * (Math.min(HOUR / 2, from + ms - at) / HOUR);
  return Math.round(total);
}

/** A window of limit readings: each hour's use, from the window's start to now. */
function track(
  provider: string,
  providerName: string,
  limit: string,
  minutes: number,
  resetsIn: number,
  perHour: number,
  now: number,
): LimitTrack {
  const resets = now + resetsIn;
  const start = resets - minutes * 60_000;
  const points: [number, number, number][] = [];
  let used = 0;
  for (let at = start + HOUR / 2; at <= now; at += HOUR / 2) {
    used = Math.min(100, used + level(at, minutes) * perHour * 0.5);
    points.push([Math.round(at), Math.round(used * 10) / 10, Math.round(resets)]);
  }
  if (points.length === 0) points.push([now - 60_000, 0, resets]);
  return { host: 'lab', provider, providerName, limit, windowMinutes: minutes, points };
}

/** The daemon's `analytics` answer for what the page asks. */
export function usageAnalytics(asked: {
  from?: string;
  to?: string;
  bucket?: number;
  starts?: string[];
  limits?: boolean;
}): AnalyticsSeries {
  const now = asked.to ? Date.parse(asked.to) : Date.now();
  const bucket = asked.bucket ?? 3_600;
  const from = asked.from ? Date.parse(asked.from) : now - DAY;
  const starts = asked.starts?.map((each) => Date.parse(each)) ?? [];
  const count = starts.length || Math.max(1, Math.ceil((now - from) / (bucket * 1_000)));
  const at = (index: number) => starts[index] ?? from + index * bucket * 1_000;
  const length = (index: number) =>
    Math.min(now, index + 1 < count ? at(index + 1) : at(index) + bucket * 1_000) - at(index);
  const summary = MODELS.map(([model, provider, providerName], seed) => {
    let total = 0;
    for (let index = 0; index < count; index++)
      total += tokensIn(at(index), length(index), MODELS[seed][3], seed);
    const cached = Math.round(total * 0.62);
    const output = Math.round(total * 0.05);
    return {
      host: 'lab',
      provider,
      providerName,
      route: 'direct' as const,
      model,
      subagent: false,
      n: Math.max(1, Math.round(total / 38_000)),
      tokens: { input: total - cached - output, cachedInput: cached, cacheWrite: 0, output },
    };
  });
  const buckets = MODELS.flatMap((_, cell) =>
    Array.from({ length: count }, (_, index) => ({
      bucket: index,
      cell,
      tokens: tokensIn(at(index), length(index), MODELS[cell][3], cell),
    })).filter((entry) => entry.tokens > 0),
  );
  const uses = summary.flatMap((cell, index) =>
    WORK[cell.model].map(([warp, share]) => ({
      cell: index,
      warp,
      n: Math.max(1, Math.round(cell.n * share)),
      tokens: Math.round(
        (cell.tokens.input + cell.tokens.cachedInput + cell.tokens.output) * share,
      ),
    })),
  );
  const perBucket = Array.from({ length: count }, (_, index) =>
    buckets.filter((entry) => entry.bucket === index).reduce((sum, entry) => sum + entry.tokens, 0),
  );
  const limits = asked.limits
    ? [
        track('chatgpt', 'ChatGPT', 'codex/primary', 300, 2 * HOUR + 14 * 60_000, 26, now),
        track('chatgpt', 'ChatGPT', 'codex/secondary', 10_080, 2 * DAY + 7 * HOUR, 2.5, now),
        track('claude-code', 'Claude Code', 'anthropic/5h', 300, 3 * HOUR + 40 * 60_000, 30, now),
        track('claude-code', 'Claude Code', 'anthropic/7d', 10_080, 4 * DAY + 2 * HOUR, 1.6, now),
      ]
    : [];
  return {
    from: new Date(at(0)).toISOString(),
    to: new Date(now).toISOString(),
    bucket,
    count,
    groups: [
      {
        warp: null,
        subagent: false,
        sampling: perBucket.map(() => 0),
        input: perBucket.map((tokens) => Math.round(tokens * 0.33)),
        cachedInput: perBucket.map((tokens) => Math.round(tokens * 0.62)),
        cacheWrite: perBucket.map(() => 0),
        output: perBucket.map(
          (tokens) => tokens - Math.round(tokens * 0.33) - Math.round(tokens * 0.62),
        ),
      },
    ],
    peaks: { all: [], topLevel: [], subagent: [] },
    today: { topLevel: { tokens: 0, seconds: 0 }, subagent: { tokens: 0, seconds: 0 } },
    inFlight: { topLevel: 0, subagent: 0 },
    latency: { summaryGamma: 1.02, bucketGamma: 1.05, summary, buckets, uses, limits },
  } as AnalyticsSeries;
}
