/*
 * The Chief of Staff's mark: a cloud of fine points that takes a shape for
 * whatever the Chief is doing. A turning sphere at rest, rippling while it
 * thinks, three orbits while its crew works, pulled tight in amber with rings
 * leaving it when it needs you, and a tick when it is done.
 *
 * A captain wears the same points as a ring, the Chief's equator on its own,
 * in its project's colour: it wobbles while it thinks, breaks into four
 * runners while its crew works, closes to a small amber circle when it needs
 * you, and makes the same tick.
 *
 * Every mark is a canvas drawn by one shared animation loop. A mark off screen
 * is not drawn, a still mark draws once, and Reduce Motion holds each pose.
 */
import type { Mood } from './chief';

type Rgb = readonly [number, number, number];

const TAU = Math.PI * 2;
const AMBER: Rgb = [245, 165, 36];
/** Where the tick runs, in the mark's 100-unit box. */
const TICK = [
  [27, 52],
  [43, 67],
  [74, 34],
] as const;
const SHORT_ARM = Math.hypot(16, 15) / (Math.hypot(16, 15) + Math.hypot(31, 33));

const clamp = (x: number, lo = 0, hi = 1) => (x < lo ? lo : x > hi ? hi : x);
const ease = (x: number) => 1 - (1 - clamp(x)) ** 3;
const mix = (a: Rgb, b: Rgb, f: number): Rgb => [
  a[0] + (b[0] - a[0]) * f,
  a[1] + (b[1] - a[1]) * f,
  a[2] + (b[2] - a[2]) * f,
];
const css = (c: Rgb) => `rgb(${c[0] | 0} ${c[1] | 0} ${c[2] | 0})`;
const hash = (n: number) => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
};
const approach = (cur: number, target: number, rate: number, dt: number) =>
  cur + (target - cur) * (1 - Math.exp(-rate * dt));

function onTick(u: number): [number, number] {
  const [a, b, c] = TICK;
  if (u < SHORT_ARM) {
    const f = u / SHORT_ARM;
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  const f = (u - SHORT_ARM) / (1 - SHORT_ARM);
  return [b[0] + (c[0] - b[0]) * f, b[1] + (c[1] - b[1]) * f];
}

/** One fine point, with its home on a unit sphere and its own spring. */
interface Point {
  hx: number;
  hy: number;
  hz: number;
  s: number;
  s2: number;
  k: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  a: number;
}

function points(n: number): Point[] {
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    // an even spread over the sphere (a Fibonacci lattice)
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y);
    const th = i * 2.39996323;
    out.push({
      hx: Math.cos(th) * r,
      hy: y,
      hz: Math.sin(th) * r,
      s: hash(i + 1),
      s2: hash(i * 7 + 3),
      k: 0.05 + 0.06 * hash(i * 13 + 5),
      x: 50,
      y: 50,
      z: 0,
      vx: 0,
      vy: 0,
      a: 1,
    });
  }
  return out;
}

/** Whose mark it is: the Chief's sphere, or a captain's ring. */
export type Kind = 'chief' | 'captain';

type Place = [number, number, number, number];

function tickAt(p: Point, t: number): Place {
  // spread across the stroke, at right angles to whichever arm the point is on
  const [x, y] = onTick(p.s);
  const off = (p.s2 - 0.5) * 7.5;
  const side = p.s < SHORT_ARM ? -1 : 1;
  return [
    x + off * 0.7,
    y + off * 0.7 * side + Math.sin(t * 1.3 + p.s * 5) * 0.5,
    (p.s2 - 0.5) * 10,
    1,
  ];
}

/** Where a captain's point belongs: on its ring, or in the tick. */
function ringTarget(mood: Mood, p: Point, t: number, small: boolean): Place {
  if (mood === 'done') return tickAt(p, t);
  let ang = p.s2 * TAU + t * 0.5;
  let r = 31 + (p.s - 0.5) * 2.4;
  let flat = small ? 0.5 : 0.36;
  let tilt = -0.32 + 0.1 * Math.sin(t * 0.6);
  if (mood === 'think') r += 3.2 * Math.sin(ang * 3 + t * 2.2);
  if (mood === 'work') {
    // four runners chasing round the ring
    const k = Math.floor(p.s2 * 4);
    ang = (k / 4) * TAU + ((p.s2 * 4) % 1) * 1.1 + t * 3.2;
  }
  if (mood === 'wait') {
    r = 17 + (p.s - 0.5) * 2 + 1.6 * Math.sin(t * 4);
    flat = 1;
    tilt = 0;
  }
  const x = Math.cos(ang) * r;
  const y = Math.sin(ang) * r * flat;
  return [
    50 + x * Math.cos(tilt) - y * Math.sin(tilt),
    50 + x * Math.sin(tilt) + y * Math.cos(tilt),
    Math.sin(ang) * r,
    1,
  ];
}

/** Where a point belongs in a pose: x, y, depth and opacity. */
function target(mood: Mood, p: Point, i: number, t: number): Place {
  if (mood === 'work') {
    // a small core, and the rest on three orbits, the middle one turning the other way
    if (p.s < 0.1) return [50 + p.hx * 6, 50 + p.hy * 6, p.hz * 6, 1];
    const ring = i % 3;
    const ang = p.s2 * TAU + t * (1.9 + ring * 0.3) * (ring === 1 ? -1 : 1);
    const r = 33 + (p.s - 0.5) * 3;
    const x = Math.cos(ang) * r;
    const y = Math.sin(ang) * r * 0.28;
    const rot = (ring - 1) * 1.05;
    return [
      50 + x * Math.cos(rot) - y * Math.sin(rot),
      50 + x * Math.sin(rot) + y * Math.cos(rot),
      Math.sin(ang) * r,
      1,
    ];
  }
  if (mood === 'wait') {
    // pulled tight, with rings of points leaving it to call you
    if (p.s < 0.68) {
      const r = 12 * (1 + 0.08 * Math.sin(t * 4));
      return [50 + p.hx * r, 50 + p.hy * r, p.hz * r, 1];
    }
    const f = (t * 0.7 + p.s2) % 1;
    const r = 14 + f * 26;
    const ang = Math.atan2(p.hy, p.hx);
    return [50 + Math.cos(ang) * r, 50 + Math.sin(ang) * r, 0, (1 - f) * 0.9];
  }
  if (mood === 'done') return tickAt(p, t);
  // rest and think: a turning sphere, which thinking ripples like brain waves
  const a = t * (mood === 'think' ? 0.2 : 0.38);
  let r = 33 + 1.2 * Math.sin(t * 1.4);
  if (mood === 'think') {
    const lat = Math.asin(p.hy);
    const lon = Math.atan2(p.hz, p.hx);
    r *= 1 + 0.14 * Math.sin(5 * lat + t * 2.4) * Math.cos(3 * lon - t * 1.6);
  }
  const x = p.hx * Math.cos(a) + p.hz * Math.sin(a);
  const z = p.hz * Math.cos(a) - p.hx * Math.sin(a);
  const tilt = 0.38;
  const y = p.hy * Math.cos(tilt) - z * Math.sin(tilt);
  const zz = p.hy * Math.sin(tilt) + z * Math.cos(tilt);
  return [50 + x * r, 50 + y * r, zz * r, 1];
}

const ALPHAS = [0.22, 0.45, 0.7, 1];

function readColour(text: string): Rgb {
  const n = (text.match(/[\d.]+/g) ?? ['0', '0', '0']).slice(0, 3).map(Number);
  const scale = text.startsWith('color(') ? 255 : 1;
  return [n[0] * scale, n[1] * scale, n[2] * scale];
}

/** A mark's canvas and the state of its points. */
class Mark {
  readonly ctx: CanvasRenderingContext2D;
  mood: Mood;
  prev: Mood;
  /** The mark's own clock, in seconds; marks start at different moments. */
  t: number;
  since = -9;
  visible = true;
  snap = true;
  ink: Rgb = [0, 146, 94];
  scale = 1;
  dot = 1;
  pts: Point[];

  constructor(
    readonly canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    readonly size: number,
    mood: Mood,
    readonly still: boolean,
    readonly kind: Kind,
  ) {
    this.ctx = ctx;
    this.mood = mood;
    this.prev = mood;
    this.t = 4 + Math.random() * 40;
    const [large, mid, small] = kind === 'captain' ? [600, 260, 120] : [1100, 420, 170];
    this.pts = points(size >= 120 ? large : size >= 40 ? mid : small);
    this.fit();
    this.recolour();
  }

  fit() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const px = Math.round(this.size * dpr);
    if (this.canvas.width !== px) this.canvas.width = px;
    if (this.canvas.height !== px) this.canvas.height = px;
    this.scale = px / 100;
    // a point is about a pixel across, a little more on the smallest marks
    this.dot = Math.max(1.6 / this.scale, ((this.size < 34 ? 1.35 : 1.05) * 100) / this.size);
  }

  recolour() {
    // --chief-ink and --lead-ink may hold color-mix() or light-dark(): let the browser resolve them
    const host = this.canvas.parentElement ?? document.body;
    const probe = document.createElement('span');
    const ink = this.kind === 'captain' ? '--lead-ink' : '--chief-ink';
    probe.style.cssText = `position:absolute;visibility:hidden;color:#00925e;color:var(${ink})`;
    host.appendChild(probe);
    this.ink = readColour(getComputedStyle(probe).color);
    probe.remove();
  }

  set(mood: Mood) {
    if (mood === this.mood) return;
    this.prev = this.mood;
    this.mood = mood;
    this.since = this.t;
    // a small burst outwards before the points find the new shape
    for (const p of this.pts) {
      p.vx += (p.x - 50) * 0.06;
      p.vy += (p.y - 50) * 0.06;
    }
  }

  tone(): Rgb {
    const to = this.mood === 'wait' ? AMBER : this.ink;
    const from = this.prev === 'wait' ? AMBER : this.ink;
    return mix(from, to, ease((this.t - this.since) / 0.45));
  }

  frame(dt: number) {
    this.t += dt;
    const { ctx } = this;
    const f = Math.min(dt * 60, 3);
    const damp = 0.8 ** f;
    const paths = ALPHAS.map(() => new Path2D());
    this.pts.forEach((p, i) => {
      const [tx, ty, tz, ta] =
        this.kind === 'captain'
          ? ringTarget(this.mood, p, this.t, this.size < 34)
          : target(this.mood, p, i, this.t);
      if (this.snap) {
        p.x = tx;
        p.y = ty;
        p.z = tz;
        p.a = ta;
        p.vx = 0;
        p.vy = 0;
      } else {
        p.vx = p.vx * damp + (tx - p.x) * p.k * f;
        p.vy = p.vy * damp + (ty - p.y) * p.k * f;
        p.x += p.vx * f * 0.5;
        p.y += p.vy * f * 0.5;
        p.z = approach(p.z, tz, 8, dt);
        p.a = approach(p.a, ta, 6, dt);
      }
      const depth = clamp((p.z + 34) / 68);
      const level = Math.min(3, Math.floor(depth * 4 * p.a));
      const s = this.dot * (0.75 + 0.5 * depth);
      paths[level].rect(p.x - s / 2, p.y - s / 2, s, s);
    });
    this.snap = false;
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    ctx.clearRect(0, 0, 100, 100);
    ctx.fillStyle = css(this.tone());
    paths.forEach((path, level) => {
      ctx.globalAlpha = ALPHAS[level];
      ctx.fill(path);
    });
    ctx.globalAlpha = 1;
  }

  /** Draws the pose at once, with no motion. */
  hold() {
    this.snap = true;
    this.since = this.t - 9;
    this.frame(0);
  }
}

const marks = new Set<Mark>();
let raf = 0;
let last = 0;
let watching = false;
let calm: MediaQueryList | undefined;
let seen: IntersectionObserver | undefined;

const moving = (m: Mark) => !m.still && !calm?.matches;

function loop(now: number) {
  raf = 0;
  const dt = Math.min(0.05, last ? (now - last) / 1000 : 1 / 60);
  last = now;
  let any = false;
  for (const m of marks) {
    if (!moving(m) || !m.visible) continue;
    m.frame(dt);
    any = true;
  }
  if (any) raf = requestAnimationFrame(loop);
  else last = 0;
}

function wake() {
  if (!raf && [...marks].some((m) => moving(m) && m.visible)) raf = requestAnimationFrame(loop);
}

function recolourAll() {
  for (const m of marks) {
    m.recolour();
    if (!moving(m)) m.hold();
  }
}

/** Sets up what every mark shares, once, the first time one is drawn. */
function watch() {
  if (watching) return;
  watching = true;
  calm = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  calm?.addEventListener?.('change', () => {
    for (const m of marks) if (!moving(m)) m.hold();
    wake();
  });
  if (typeof IntersectionObserver === 'function') {
    seen = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        for (const m of marks) if (m.canvas === entry.target) m.visible = entry.isIntersecting;
      }
      wake();
    });
  }
  // the accent and the theme live on the root; follow them
  new MutationObserver(recolourAll).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-accent', 'data-theme', 'class', 'style'],
  });
  window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', recolourAll);
}

export interface Drawn {
  set(mood: Mood): void;
  stop(): void;
}

/**
 * Draws the Chief, or a captain, on a canvas. Returns nothing where a canvas
 * cannot be drawn on, such as in tests; the canvas then stays empty.
 */
export function drawChief(
  canvas: HTMLCanvasElement,
  size: number,
  mood: Mood,
  still = false,
  kind: Kind = 'chief',
): Drawn | undefined {
  let ctx: CanvasRenderingContext2D | null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx) return undefined;
  watch();
  const mark = new Mark(canvas, ctx, size, mood, still, kind);
  marks.add(mark);
  seen?.observe(canvas);
  mark.hold();
  wake();
  return {
    set(next) {
      mark.set(next);
      if (moving(mark)) wake();
      else mark.hold();
    },
    stop() {
      marks.delete(mark);
      seen?.unobserve(canvas);
    },
  };
}
