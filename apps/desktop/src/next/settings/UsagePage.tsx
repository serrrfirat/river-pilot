import { useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useProviderLimits } from '../../providerLimits';
import type { Warp } from '../../types';
import { useApp } from '../data/store';
import { Group } from './parts';
import {
  compact,
  modelSlots,
  modelUsage,
  monthAtThisRate,
  paceOf,
  paceWords,
  projectName,
  spanWords,
  subscriptionsOf,
  USAGE_SPANS,
  useUsageSeries,
  whenWords,
  type LimitWindow,
  type ModelShare,
  type ModelUsage,
  type Pace,
  type Subscription,
  type UsageSpan,
} from './usage';

const SPAN_KEY = 'river-pilot-next-usage-span';

/** The wall clock, a tick a minute, so resets and paces count down while open. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Settings › Usage: each subscription's windows, how fast they fill and
 * whether they last to their reset, then the tokens each model used and
 * what for.
 */
export function UsagePage() {
  const [span, setSpan] = useState<UsageSpan>(() => {
    const saved = localStorage.getItem(SPAN_KEY);
    return saved === 'day' || saved === 'month' ? saved : 'week';
  });
  const choose = (next: UsageSpan) => {
    setSpan(next);
    localStorage.setItem(SPAN_KEY, next);
  };
  const kinds =
    span === 'month' ? (['limits', 'month'] as const) : (['limits', 'month', span] as const);
  const { series, failed } = useUsageSeries(kinds);
  const now = useNow();
  const providers = useApp((state) => state.config.providers);
  const warps = useApp((state) => state.warps);
  const hosted = useProviderLimits();
  const subscriptions = useMemo(
    () => subscriptionsOf(series.limits?.latency?.limits ?? [], hosted ?? [], providers, now),
    [series.limits, hosted, providers, now],
  );
  const reference = useMemo(() => (series.month ? modelUsage(series.month) : null), [series.month]);
  const shownSeries = series[span];
  const shown = useMemo(() => (shownSeries ? modelUsage(shownSeries) : null), [shownSeries]);
  const slots = useMemo(() => modelSlots(reference, shown), [reference, shown]);
  return (
    <div className="us">
      <span data-setting="subscriptions" />
      <Group
        title="Subscriptions"
        aside={series.limits ? 'Read from each reply' : failed ? 'Could not read' : 'Reading…'}
      >
        {subscriptions.length === 0 ? (
          <p className="us-empty">
            {series.limits
              ? 'No plan here reports its limits yet. Sign in with ChatGPT or use Claude Code under Models, and how much of it you use shows here.'
              : 'Reading your plans…'}
          </p>
        ) : (
          subscriptions.map((subscription) => (
            <Plan key={subscription.provider} subscription={subscription} now={now} />
          ))
        )}
      </Group>
      <Group
        title="Models"
        aside={
          <span className="seg" role="group" aria-label="Span">
            {USAGE_SPANS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={span === key ? 'is-on' : undefined}
                aria-pressed={span === key}
                onClick={() => choose(key)}
              >
                {label}
              </button>
            ))}
          </span>
        }
      >
        <span data-setting="models-usage" />
        {shown ? (
          <Models usage={shown} span={span} slots={slots} warps={warps} />
        ) : (
          <p className="us-empty">
            {failed ? 'Your usage could not be read.' : 'Reading your usage…'}
          </p>
        )}
      </Group>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subscriptions

function Plan({ subscription, now }: { subscription: Subscription; now: number }) {
  const { windows } = subscription;
  // The longest window draws its path to the reset: that is the one a week of work runs into.
  const drawn = [...windows].reverse().find((window) => window.windowMs && window.resetsAt);
  const paces = windows.map((window) => paceOf(window, now));
  const worst = paces.find((pace) => pace.state === 'out' || pace.state === 'over');
  const checked = windows.length ? Math.max(...windows.map((window) => window.checkedAt)) : null;
  return (
    <section className="us-plan" aria-label={subscription.name}>
      <header>
        <b>{subscription.name}</b>
        <small className={worst ? 'is-bad' : undefined}>
          {worst
            ? worst.state === 'out'
              ? 'A limit is used up'
              : 'Runs out before it resets'
            : checked
              ? `Read ${now - checked < 60_000 ? 'just now' : `${spanWords(now - checked)} ago`}`
              : ''}
        </small>
      </header>
      {windows.length === 0 ? (
        <p className="us-wait">{subscription.waiting}</p>
      ) : (
        <>
          <div className="us-wins">
            {windows.map((window, index) => (
              <Meter key={window.key} window={window} pace={paces[index]} now={now} />
            ))}
          </div>
          {drawn && <Burn window={drawn} pace={paceOf(drawn, now)} now={now} />}
        </>
      )}
    </section>
  );
}

const TONES: Record<Pace['state'], string> = {
  early: 'ok',
  under: 'ok',
  unknown: 'ok',
  close: 'close',
  over: 'over',
  out: 'out',
};

function Meter({ window, pace, now }: { window: LimitWindow; pace: Pace; now: number }) {
  const used = Math.round(window.used);
  const projected =
    pace.projected === null ? null : Math.min(100, Math.max(window.used, pace.projected));
  return (
    <div className="us-meter" data-tone={TONES[pace.state]}>
      <div className="us-m-h">
        <span>{window.label}</span>
        <b>
          {used}%<small> used</small>
        </b>
      </div>
      <div
        className="us-bar"
        role="meter"
        aria-label={`${window.label} limit`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        aria-valuetext={`${used}% used. ${paceWords(window, pace, now)}`}
      >
        {projected !== null && projected > window.used && (
          <i
            className="us-proj"
            style={{ left: `${window.used}%`, width: `${projected - window.used}%` }}
          />
        )}
        <i className="us-fill" style={{ width: `${Math.min(100, window.used)}%` }} />
        {pace.elapsed !== null && pace.state !== 'out' && (
          <span
            className="us-tick"
            style={{ left: `${pace.elapsed * 100}%` }}
            title="An even pace would have used this much by now"
          />
        )}
      </div>
      <p>
        {window.resetsAt && pace.state !== 'out' && (
          <span className="us-reset">Resets in {spanWords(window.resetsAt - now)}. </span>
        )}
        {paceWords(window, pace, now)}
      </p>
    </div>
  );
}

const BURN_W = 640;
const BURN_H = 132;
const PAD = { left: 34, right: 12, top: 12, bottom: 22 };

/** The window from its start to its reset: what was used, an even pace, and where this pace goes. */
function Burn({ window, pace, now }: { window: LimitWindow; pace: Pace; now: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const end = window.resetsAt!;
  const start = end - window.windowMs!;
  const plotW = BURN_W - PAD.left - PAD.right;
  const plotH = BURN_H - PAD.top - PAD.bottom;
  const x = (at: number) =>
    PAD.left + ((Math.max(start, Math.min(end, at)) - start) / (end - start)) * plotW;
  const y = (used: number) => PAD.top + (1 - Math.max(0, Math.min(100, used)) / 100) * plotH;
  const clock = Math.min(now, end);
  // Used only rises inside a window: a step at each reading, from nothing at its start.
  const points: [number, number][] = [[start, 0], ...window.points.filter(([at]) => at >= start)];
  points.push([clock, window.used]);
  let used = `M${x(start)},${y(0)}`;
  for (let index = 1; index < points.length; index++) {
    const [at, value] = points[index];
    used += `H${x(at)}V${y(value)}`;
  }
  const area = `${used}V${y(0)}Z`;
  let ahead = '';
  if (pace.state === 'over' && pace.runsOutAt)
    ahead = `M${x(clock)},${y(window.used)}L${x(pace.runsOutAt)},${y(100)}H${x(end)}`;
  else if (pace.projected !== null)
    ahead = `M${x(clock)},${y(window.used)}L${x(end)},${y(pace.projected)}`;
  const days = window.windowMs! >= 2 * 86_400_000;
  const ticks: number[] = [];
  if (days) {
    const first = new Date(start);
    first.setHours(24, 0, 0, 0);
    for (let at = first.getTime(); at < end; at += 86_400_000) ticks.push(at);
  } else {
    const first = new Date(start);
    first.setMinutes(60, 0, 0);
    for (let at = first.getTime(); at < end; at += 3_600_000) ticks.push(at);
  }
  const tickWords = (at: number) =>
    days
      ? new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(at)
      : new Intl.DateTimeFormat(undefined, { hour: '2-digit', hourCycle: 'h23' }).format(at);
  const hovered = hover === null ? null : readAt(points, hover);
  const onMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const ratio = ((event.clientX - box.left) / box.width) * BURN_W;
    const at = start + ((ratio - PAD.left) / plotW) * (end - start);
    setHover(at < start || at > clock ? null : at);
  };
  return (
    <figure className="us-burn" data-tone={TONES[pace.state]}>
      <figcaption>
        {window.label} window, {dayWords(start)} to {dayWords(end)}
      </figcaption>
      <div className="us-burn-plot">
        <svg
          viewBox={`0 0 ${BURN_W} ${BURN_H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${window.label} window: ${Math.round(window.used)}% used. ${paceWords(window, pace, now)}`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >
          {[0, 50, 100].map((level) => (
            <line
              key={level}
              className={level === 100 ? 'us-cap' : 'us-grid'}
              x1={PAD.left}
              x2={BURN_W - PAD.right}
              y1={y(level)}
              y2={y(level)}
            />
          ))}
          <line className="us-even" x1={x(start)} y1={y(0)} x2={x(end)} y2={y(100)} />
          <path className="us-area" d={area} />
          <path className="us-used" d={used} />
          {ahead && <path className="us-ahead" d={ahead} />}
          <line className="us-now" x1={x(clock)} x2={x(clock)} y1={PAD.top} y2={y(0)} />
          <circle className="us-dot" cx={x(clock)} cy={y(window.used)} r={3.5} />
          {hovered && (
            <>
              <line
                className="us-hair"
                x1={x(hovered[0])}
                x2={x(hovered[0])}
                y1={PAD.top}
                y2={y(0)}
              />
              <circle className="us-dot" cx={x(hovered[0])} cy={y(hovered[1])} r={3.5} />
            </>
          )}
        </svg>
        <span className="us-y" style={{ top: `${(y(100) / BURN_H) * 100}%` }}>
          100%
        </span>
        <span className="us-y" style={{ top: `${(y(50) / BURN_H) * 100}%` }}>
          50%
        </span>
        {ticks.map((at) => (
          <span key={at} className="us-x" style={{ left: `${(x(at) / BURN_W) * 100}%` }}>
            {tickWords(at)}
          </span>
        ))}
        {hovered && (
          <div
            className="us-tip"
            role="tooltip"
            style={{ left: `${(x(hovered[0]) / BURN_W) * 100}%` }}
          >
            <b>{Math.round(hovered[1])}% used</b>
            <small>{whenWords(hovered[0], now)}</small>
          </div>
        )}
      </div>
      <ul className="us-key">
        <li>
          <i className="k-used" />
          Used
        </li>
        <li>
          <i className="k-ahead" />
          At this pace
        </li>
        <li>
          <i className="k-even" />
          Even pace to the limit
        </li>
      </ul>
    </figure>
  );
}

/** A window's edge as people say it: "Wed, Dec 16, 14:00". */
function dayWords(at: number) {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

/** The used percent at `at`: the newest reading at or before it. */
function readAt(points: readonly [number, number][], at: number): [number, number] {
  let found = points[0];
  for (const point of points) if (point[0] <= at) found = point;
  return [at, found[1]];
}

// ---------------------------------------------------------------------------
// Models

function Models({
  usage,
  span,
  slots,
  warps,
}: {
  usage: ModelUsage;
  span: UsageSpan;
  slots: Map<string, number>;
  warps: readonly Warp[];
}) {
  const [view, setView] = useState<'models' | 'projects'>('models');
  const words = USAGE_SPANS.find(([key]) => key === span)![2];
  if (usage.total === 0) return <p className="us-empty">No model calls in {words}.</p>;
  const top = usage.models[0];
  return (
    <div className="us-models">
      <p className="us-sum">
        <b>{compact(usage.total)}</b> tokens in {words}, over <b>{usage.calls.toLocaleString()}</b>{' '}
        {usage.calls === 1 ? 'call' : 'calls'}
        {top ? (
          <>
            , <b>{Math.round((top.tokens / usage.total) * 100)}%</b> of them on{' '}
            <bdi>{top.model}</bdi>
          </>
        ) : null}
        . <b>{Math.round(usage.cachedShare * 100)}%</b> of what models read came from a cache.
        {span !== 'month' && (
          <>
            {' '}
            At this rate, about <b>{compact(monthAtThisRate(usage, span))}</b> in 30 days.
          </>
        )}
      </p>
      <Bars usage={usage} slots={slots} span={span} />
      <div className="us-tbl-h">
        <span className="seg" role="group" aria-label="Show">
          <button
            type="button"
            className={view === 'models' ? 'is-on' : undefined}
            aria-pressed={view === 'models'}
            onClick={() => setView('models')}
          >
            By model
          </button>
          <button
            type="button"
            className={view === 'projects' ? 'is-on' : undefined}
            aria-pressed={view === 'projects'}
            onClick={() => setView('projects')}
          >
            By project
          </button>
        </span>
        <small>Tokens · calls</small>
      </div>
      {view === 'models' ? (
        <ul className="us-rows" aria-label="Tokens by model">
          {usage.models.map((model) => (
            <ModelRow
              key={model.model}
              model={model}
              total={usage.total}
              slot={slots.get(model.model)}
              warps={warps}
            />
          ))}
        </ul>
      ) : (
        <ul className="us-rows" aria-label="Tokens by project">
          {usage.projects.map((project) => {
            const share = project.tokens / usage.total;
            const [lead, leadTokens] = project.models[0] ?? ['', 0];
            return (
              <li key={project.warp ?? ''} className="us-row">
                <div className="us-r-name">
                  <b>
                    <bdi>{projectName(project.warp, warps)}</bdi>
                  </b>
                  <small>
                    {lead
                      ? project.models.length === 1
                        ? `All on ${lead}`
                        : `Mostly ${lead} (${Math.round((leadTokens / Math.max(1, project.tokens)) * 100)}%), ${project.models.length - 1} more`
                      : ''}
                  </small>
                </div>
                <Share value={share} />
                <span className="us-num">{compact(project.tokens)}</span>
                <span className="us-num us-calls">{project.calls.toLocaleString()}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Share({ value, slot }: { value: number; slot?: number }) {
  return (
    <span className="us-share" aria-label={`${Math.round(value * 100)}% of all tokens`}>
      <i style={{ width: `${Math.max(1.5, value * 100)}%` }} data-slot={slot ?? 'o'} />
      <small>{value < 0.01 ? '<1' : Math.round(value * 100)}%</small>
    </span>
  );
}

function ModelRow({
  model,
  total,
  slot,
  warps,
}: {
  model: ModelShare;
  total: number;
  slot: number | undefined;
  warps: readonly Warp[];
}) {
  const uses = model.uses.slice(0, 3);
  const more = model.uses.length - uses.length;
  return (
    <li className="us-row">
      <div className="us-r-name">
        <b>
          <i className="us-sw" data-slot={slot ?? 'o'} aria-hidden="true" />
          <bdi>{model.model}</bdi>
          {model.providers.length > 0 && <em>{model.providers.join(', ')}</em>}
        </b>
        <small>
          {uses.length === 0 || (uses.length === 1 && !uses[0].warp)
            ? 'Not for a project'
            : `For ${uses
                .map(
                  (use) =>
                    `${use.warp ? projectName(use.warp, warps) : 'no project'} ${Math.round((use.tokens / Math.max(1, model.tokens)) * 100)}%`,
                )
                .join(', ')}${more > 0 ? `, ${more} more` : ''}`}
        </small>
      </div>
      <Share value={model.tokens / total} slot={slot} />
      <span className="us-num">{compact(model.tokens)}</span>
      <span className="us-num us-calls">{model.calls.toLocaleString()}</span>
    </li>
  );
}

const BARS_H = 120;

/** Tokens per bucket, stacked by model, each in its colour, the rest as Other. */
function Bars({
  usage,
  slots,
  span,
}: {
  usage: ModelUsage;
  slots: Map<string, number>;
  span: UsageSpan;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const count = usage.buckets.length;
  const layers = useMemo(() => {
    const named = usage.models.filter((model) => slots.has(model.model));
    return usage.buckets.map((all, index) => {
      const parts = named
        .map((model) => ({
          model: model.model,
          slot: slots.get(model.model)!,
          value: model.buckets[index],
        }))
        .filter((part) => part.value > 0)
        .sort((a, b) => a.slot - b.slot);
      const rest = Math.max(0, all - parts.reduce((sum, part) => sum + part.value, 0));
      return { parts, rest, all };
    });
  }, [usage, slots]);
  const max = Math.max(1, ...layers.map((layer) => layer.all));
  const label = (index: number) => {
    const at = usage.starts[index];
    return span === 'day'
      ? new Intl.DateTimeFormat(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(at)
      : new Intl.DateTimeFormat(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        }).format(at);
  };
  const every = Math.max(1, Math.ceil(count / 7));
  const legend = usage.models.filter((model) => slots.has(model.model));
  const other =
    usage.models.some((model) => !slots.has(model.model)) || layers.some((layer) => layer.rest > 0);
  const shown = hover === null ? null : layers[hover];
  return (
    <figure className="us-bars">
      <div
        className="us-bars-plot"
        style={{ height: BARS_H }}
        onPointerLeave={() => setHover(null)}
      >
        <span className="us-y" style={{ top: 0 }}>
          {compact(max)}
        </span>
        <div className="us-cols" style={{ gridTemplateColumns: `repeat(${count}, 1fr)` }}>
          {layers.map((layer, index) => (
            <div
              key={usage.starts[index]}
              className={`us-col${hover === index ? ' is-hover' : ''}`}
              onPointerEnter={() => setHover(index)}
              aria-label={`${label(index)}: ${compact(layer.all)} tokens`}
            >
              <div className="us-stack" style={{ height: `${(layer.all / max) * 100}%` }}>
                {layer.parts.map((part) => (
                  <i key={part.model} data-slot={part.slot} style={{ flexGrow: part.value }} />
                ))}
                {layer.rest > 0 && <i data-slot="o" style={{ flexGrow: layer.rest }} />}
              </div>
            </div>
          ))}
        </div>
        {shown && hover !== null && shown.all > 0 && (
          <div
            className="us-tip"
            role="tooltip"
            style={{ left: `${((hover + 0.5) / count) * 100}%` }}
          >
            <b>
              {label(hover)} · {compact(shown.all)}
            </b>
            {[...shown.parts].reverse().map((part) => (
              <small key={part.model}>
                <i className="us-sw" data-slot={part.slot} />
                {part.model} <span>{compact(part.value)}</span>
              </small>
            ))}
            {shown.rest > 0 && (
              <small>
                <i className="us-sw" data-slot="o" />
                Other <span>{compact(shown.rest)}</span>
              </small>
            )}
          </div>
        )}
      </div>
      <div className="us-xs" style={{ gridTemplateColumns: `repeat(${count}, 1fr)` }}>
        {layers.map((_, index) => (
          <span key={usage.starts[index]}>{index % every === 0 ? label(index) : ''}</span>
        ))}
      </div>
      <ul className="us-key" aria-label="Models">
        {legend.map((model) => (
          <li key={model.model}>
            <i className="us-sw" data-slot={slots.get(model.model)} />
            <bdi>{model.model}</bdi>
          </li>
        ))}
        {other && (
          <li>
            <i className="us-sw" data-slot="o" />
            Other
          </li>
        )}
      </ul>
    </figure>
  );
}
