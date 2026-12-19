import type { ThreadShape } from '../../threadShape';

const SHAPES: Record<ThreadShape, string> = {
  arc: 'arc',
  diamond: 'diamond',
  'dashed-ring': 'dashed',
  dot: 'dot',
  ring: 'ring',
  square: 'square',
};

/**
 * One of the app's six state shapes: working (arc), needs you (diamond),
 * waiting (dashed ring), new (dot), idle (ring), stopped (square). No two
 * states share one, so a state reads without colour.
 */
export function Shape({ shape, tone }: { shape: ThreadShape; tone: string; words: string }) {
  return (
    <i
      className="shp"
      data-shape={SHAPES[shape]}
      data-tone={tone === 'error' ? 'err' : tone}
      aria-hidden="true"
    />
  );
}
