/* The app's own marks: its name in the sidebar, and the avatars its leads wear. */
import { ChiefMark, ParticleMark, useChiefMoodNow } from './chief';
import { Icon } from './icons';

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

/** A captain's avatar: the lead's flag on the ink colour. */
export function CaptainAvatar() {
  return (
    <span className="capav">
      <Icon name="flag" size={14} stroke={2} />
    </span>
  );
}
