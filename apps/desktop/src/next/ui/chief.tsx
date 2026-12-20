/* The Chief of Staff's mark: a cloud of fine points whose shape shows what the Chief is doing. */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Thread } from '../../types';
import type { HumanNeed } from '../../NeedsYou';
import { drawChief, type Drawn, type Kind } from './particles';
// The accent is set on the root before the first mark draws.
import './accent';

/** What the Chief is doing, as its mark shows it. */
export type Mood = 'rest' | 'think' | 'work' | 'wait' | 'done';

export const MOOD_WORDS: Record<Mood, string> = {
  rest: 'Ready',
  think: 'Thinking',
  work: 'Working',
  wait: 'Needs you',
  done: 'Done',
};

/**
 * A lead's mood from its thread (the Chief's, or a captain's): waiting on the
 * user when it has asked something, thinking while it writes, working while
 * its crew does.
 */
export function moodOf(
  chief: Thread | undefined,
  needs: readonly HumanNeed[],
): Exclude<Mood, 'done'> {
  if (!chief) return 'rest';
  if (needs.some((need) => need.threadId === chief.id)) return 'wait';
  if (chief.status === 'running') return 'think';
  if (chief.status === 'delegating' || (chief.status === 'waiting' && !chief.sleep)) return 'work';
  return 'rest';
}

/** How long the Chief shows it has finished before it rests. */
export const DONE_MS = 4000;

/** A lead's mood, with a short "done" once its work settles. */
export function useSettledMood(mood: Exclude<Mood, 'done'>): Mood {
  const last = useRef(mood);
  const [finished, setFinished] = useState(false);
  useEffect(() => {
    const was = last.current;
    last.current = mood;
    if (mood !== 'rest' || (was !== 'think' && was !== 'work')) {
      setFinished(false);
      return;
    }
    setFinished(true);
    const timer = window.setTimeout(() => setFinished(false), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [mood]);
  return finished && mood === 'rest' ? 'done' : mood;
}

/** The Chief's mood, with a short "done" once its work settles. */
export function useChiefMood(chief: Thread | undefined, needs: readonly HumanNeed[]): Mood {
  return useSettledMood(moodOf(chief, needs));
}

/*
 * The mood is worked out once, where the app knows the Chief, and read by
 * each mark: only the marks re-render when it changes.
 */
let shown: Mood = 'rest';
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Works out the Chief's mood and shows it on every mark. */
export function useShowChiefMood(chief: Thread | undefined, needs: readonly HumanNeed[]) {
  const mood = useChiefMood(chief, needs);
  useEffect(() => {
    if (shown === mood) return;
    shown = mood;
    for (const listener of listeners) listener();
  }, [mood]);
}

const current = () => shown;

/** What the Chief is doing now. */
export function useChiefMoodNow(): Mood {
  return useSyncExternalStore(subscribe, current, current);
}

/**
 * The mark itself: a canvas the particle engine draws on (ui/particles.ts),
 * the Chief's sphere or a captain's ring. The points fly to a new shape when
 * the mood changes. `still` draws the resting pose without motion, for marks
 * that repeat down a page.
 */
export const ParticleMark = memo(function ParticleMark({
  mood,
  size,
  still,
  kind = 'chief',
}: {
  mood: Mood;
  size: number;
  still?: boolean;
  kind?: Kind;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawn = useRef<Drawn | undefined>(undefined);
  const latest = useRef(mood);
  useEffect(() => {
    if (!canvas.current) return;
    const mark = drawChief(canvas.current, size, latest.current, still, kind);
    drawn.current = mark;
    return () => {
      mark?.stop();
      drawn.current = undefined;
    };
  }, [size, still, kind]);
  useEffect(() => {
    latest.current = mood;
    drawn.current?.set(mood);
  }, [mood]);
  return (
    <canvas
      ref={canvas}
      className={`chief-mark is-${kind} is-${mood}${still ? ' is-still' : ''}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
});

/** The Chief of Staff's avatar, showing what it is doing unless `still`. */
export function ChiefMark({
  size = 26,
  still,
  label,
}: {
  size?: number;
  still?: boolean;
  label?: boolean;
}) {
  const mood = useChiefMoodNow();
  const pose = still ? 'rest' : mood;
  return (
    <span
      className="cav"
      style={{ width: size, height: size }}
      role={label ? 'img' : undefined}
      aria-label={label ? `Chief of Staff: ${MOOD_WORDS[pose]}` : undefined}
    >
      <ParticleMark mood={pose} size={size} still={still} />
    </span>
  );
}
