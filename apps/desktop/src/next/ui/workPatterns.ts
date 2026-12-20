/* The patterns of the dot display on a line of work: see workDots.tsx. */
import type { CSSProperties } from 'react';

export type WorkKind =
  'think' | 'read' | 'search' | 'edit' | 'run' | 'web' | 'crew' | 'wait' | 'retry' | 'compact';

export type Motion = 'wave' | 'trail' | 'fill';

interface Look {
  /** Seconds for one turn of the pattern. */
  period: number;
  motion: Motion;
  /** When in the turn a dot lights, 0 to 1, or null for a dot that stays dim. */
  at: (row: number, col: number) => number | null;
}

const SIZE = 4;
export const CELLS = Array.from({ length: SIZE * SIZE }, (_, index) => ({
  index,
  row: Math.floor(index / SIZE),
  col: index % SIZE,
}));
const fromMiddle = (row: number, col: number) => Math.hypot(row - 1.5, col - 1.5) / 2.13;
/** Where a cell sits on the edge, clockwise from the top left, or null inside. */
function edgeIndex(row: number, col: number): number | null {
  if (row === 0) return col;
  if (col === SIZE - 1) return 3 + row;
  if (row === SIZE - 1) return 9 - col;
  if (col === 0) return 12 - row;
  return null;
}
const EDGE = 12;
/** A seeker's path: cells it hops between, in order. */
const HOPS = [5, 10, 2, 12, 7, 1, 14, 8];

export const LOOKS: Record<WorkKind, Look> = {
  think: { period: 1.6, motion: 'wave', at: (r, c) => fromMiddle(r, c) * 0.55 },
  read: { period: 1.8, motion: 'trail', at: (r, c) => (r * SIZE + c) / 16 },
  search: {
    period: 2.2,
    motion: 'trail',
    at: (r, c) => {
      const hop = HOPS.indexOf(r * SIZE + c);
      return hop < 0 ? null : hop / HOPS.length;
    },
  },
  edit: { period: 2.4, motion: 'fill', at: (r, c) => ((r * SIZE + c) / 16) * 0.7 },
  run: {
    period: 1.1,
    motion: 'trail',
    at: (r, c) => {
      const edge = edgeIndex(r, c);
      return edge === null ? null : edge / EDGE;
    },
  },
  web: { period: 1.5, motion: 'wave', at: (r, c) => ((r + c) / 6) * 0.6 },
  crew: {
    period: 0.9,
    motion: 'trail',
    at: (r, c) => {
      const edge = edgeIndex(r, c);
      return edge === null ? 0 : (edge % 4) / 4;
    },
  },
  wait: {
    period: 2.6,
    motion: 'wave',
    at: (r, c) => (edgeIndex(r, c) === null ? 0 : 0.22),
  },
  retry: {
    period: 0.8,
    motion: 'trail',
    at: (r, c) => {
      const edge = edgeIndex(r, c);
      return edge === null ? null : edge / EDGE;
    },
  },
  compact: { period: 1.5, motion: 'wave', at: (r, c) => (1 - fromMiddle(r, c)) * 0.5 },
};

const DIM = 0.25;
/** A dot's brightness at a point of its own turn, as its keyframes in chief.css draw it. */
function brightness(motion: Motion, t: number): number {
  const local = ((t % 1) + 1) % 1;
  if (motion === 'wave') {
    if (local < 0.18) return DIM + ((1 - DIM) * local) / 0.18;
    if (local < 0.45) return 1 - ((1 - DIM) * (local - 0.18)) / 0.27;
    return DIM;
  }
  if (motion === 'trail') return local < 0.35 ? 1 - ((1 - DIM) * local) / 0.35 : DIM;
  return local < 0.06 ? DIM + ((1 - DIM) * local) / 0.06 : local < 0.8 ? 1 : DIM;
}

/** The moment Reduce Motion holds: a frame where each pattern reads at once. */
const STILL_AT = 0.3;

export type DotStyle = CSSProperties & { '--still'?: number };

export const STYLES: Record<WorkKind, (DotStyle | null)[]> = Object.fromEntries(
  (Object.keys(LOOKS) as WorkKind[]).map((kind) => {
    const { period, motion, at } = LOOKS[kind];
    return [
      kind,
      CELLS.map(({ row, col }) => {
        const when = at(row, col);
        if (when === null) return null;
        return {
          animationDuration: `${period}s`,
          // a negative delay starts each dot part way through its turn, so the pattern shows at once
          animationDelay: `${((when % 1) - 1) * period}s`,
          '--still': Number(brightness(motion, STILL_AT - when).toFixed(2)),
        };
      }),
    ];
  }),
) as Record<WorkKind, (DotStyle | null)[]>;

/**
 * The kind of work a step is, from its tool's name: what the display shows
 * while it is the newest step.
 */
export function kindOfTool(name: string): WorkKind {
  const tool = name.toLowerCase();
  if (/web|fetch|browse|open_page|url/.test(tool)) return 'web';
  if (/grep|glob|search|find/.test(tool)) return 'search';
  if (/bash|shell|exec|command|terminal|merge|commit|attach_pr/.test(tool)) return 'run';
  if (/edit|write|patch|apply|create_|update_|scratch|notebook/.test(tool)) return 'edit';
  if (/read|view|list|ls$|open/.test(tool)) return 'read';
  if (/delegate|task|agent|spawn|thread/.test(tool)) return 'crew';
  if (/watch|wait|sleep|status|ask/.test(tool)) return 'wait';
  return 'think';
}
