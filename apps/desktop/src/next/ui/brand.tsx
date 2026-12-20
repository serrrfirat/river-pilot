/* The app's own marks: its name in the sidebar, and the avatars its leads wear. */
import type { CSSProperties } from 'react';
import type { Thread } from '../../types';
import { HUES } from '../rail/hues';
import {
  ChiefMark,
  MOOD_WORDS,
  moodOf,
  ParticleMark,
  useChiefMoodNow,
  useSettledMood,
  type Mood,
} from './chief';

/**
 * The app's name where the sidebar starts, set in the interface's own face.
 * Its o is the Chief of Staff, doing what the Chief is doing.
 */
export function Wordmark() {
  const mood = useChiefMoodNow();
  return (
    <span className="wordmark" role="img" aria-label="Pilot">
      <span aria-hidden="true">Pil</span>
      <span className="wm-o" aria-hidden="true">
        <ParticleMark mood={mood} size={21} />
      </span>
      <span aria-hidden="true">t</span>
    </span>
  );
}

/**
 * The Chief of Staff's avatar: the o of the wordmark. `still` holds the
 * resting pose, for avatars that repeat down a conversation; `label` names
 * what it is doing for a screen reader.
 */
export function ChiefAvatar({
  size = 26,
  still,
  label,
}: {
  size?: number;
  still?: boolean;
  label?: boolean;
}) {
  return <ChiefMark size={size} still={still} label={label} />;
}

/**
 * A captain's avatar: the Chief's points as a ring, in its project's colour.
 * Without a mood it holds the resting pose, for avatars that repeat down a
 * conversation.
 */
export function CaptainAvatar({
  hue,
  size = 26,
  mood,
  label,
}: {
  hue: number | undefined;
  size?: number;
  mood?: Mood;
  label?: boolean;
}) {
  const pose = mood ?? 'rest';
  return (
    <span
      className="lav"
      style={
        { width: size, height: size, '--lead-hue': HUES[(hue ?? 0) % HUES.length] } as CSSProperties
      }
      role={label ? 'img' : undefined}
      aria-label={label ? `Captain: ${MOOD_WORDS[pose]}` : undefined}
    >
      <ParticleMark kind="captain" mood={pose} size={size} still={!mood} />
    </span>
  );
}

/** A captain's avatar that shows what its thread is doing: `asks` counts its questions. */
export function LiveCaptain({
  thread,
  hue,
  asks,
  size,
  label,
}: {
  thread: Thread;
  hue: number | undefined;
  asks: number;
  size?: number;
  label?: boolean;
}) {
  const mood = useSettledMood(asks > 0 ? 'wait' : moodOf(thread, []));
  return <CaptainAvatar hue={hue} size={size} mood={mood} label={label} />;
}
