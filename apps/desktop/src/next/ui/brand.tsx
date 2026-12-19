/* The app's own marks: its name in the sidebar, and the avatars its leads wear. */
import { Icon } from './icons';

/** The app's name where the sidebar starts: the word, set in the interface's own face. */
export function Wordmark() {
  return <span className="wordmark">Pilot</span>;
}

/** The Chief of Staff's avatar: a compass on near green. */
export function ChiefAvatar({ size = 26 }: { size?: number }) {
  return (
    <span className="cav" style={{ width: size, height: size }}>
      <Icon name="compass" size={Math.round(size * 0.62)} stroke={2} />
    </span>
  );
}

/** A captain's avatar: the lead's flag on the ink colour. */
export function CaptainAvatar() {
  return (
    <span className="capav">
      <Icon name="flag" size={14} stroke={2} />
    </span>
  );
}
