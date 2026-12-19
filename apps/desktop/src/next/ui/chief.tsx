/* The Chief of Staff's mark: a face with its crew in orbit, which shows what the Chief is doing. */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Thread } from '../../types';
import type { HumanNeed } from '../../NeedsYou';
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
 * The Chief's mood from its thread: waiting on the user when it has asked
 * something, thinking while it writes, working while its crew does.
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

/** The Chief's mood, with a short "done" once its work settles. */
export function useChiefMood(chief: Thread | undefined, needs: readonly HumanNeed[]): Mood {
  const mood = moodOf(chief, needs);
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

const CREW = [1, 2, 3] as const;
const PLANE = 'rotate(-14 32 32) translate(32 32) scale(1 .4)';

function Crew({ front }: { front?: boolean }) {
  return (
    <g className="ob-pl">
      <g transform={PLANE}>
        {CREW.map((n) => (
          <g key={n} className={`ob-spin ob-s${n}${front ? ' ob-fr' : ''}`}>
            <g className="ob-dot">
              <circle className="ob-bead" cx="0" cy="-25" r="4.3" />
            </g>
          </g>
        ))}
      </g>
    </g>
  );
}

/**
 * The mark itself. Its crew flies a tilted orbit, behind the face and in
 * front of it, and the eyes follow the lead. `still` draws the resting pose
 * without motion, for marks that repeat down a page.
 */
export const OrbitMark = memo(function OrbitMark({
  mood,
  size,
  still,
}: {
  mood: Mood;
  size: number;
  still?: boolean;
}) {
  return (
    <svg
      className={`orbit is-${mood}${still ? ' is-still' : ''}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <circle className="ob-call" cx="32" cy="32" r="19" />
      <Crew />
      <g className="ob-core">
        <circle className="ob-face" cx="32" cy="32" r="15" />
        <g className="ob-look">
          <g className="ob-eyes">
            <ellipse cx="27.2" cy="30.6" rx="2.4" ry="3.5" />
            <ellipse cx="36.8" cy="30.6" rx="2.4" ry="3.5" />
          </g>
        </g>
        <path className="ob-tick" d="M25.5 32.5 30 37 38.8 27.6" />
      </g>
      <Crew front />
    </svg>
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
      <OrbitMark mood={pose} size={size} still={still} />
    </span>
  );
}
