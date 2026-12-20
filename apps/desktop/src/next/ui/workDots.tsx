/*
 * The line a thread shows while it works carries a small dot display, 4 by 4,
 * in place of a spinner. Light moves through the dots in a different way for
 * each kind of work, as the Chief's points do for its moods: a ripple while it
 * thinks, lines read top to bottom, a seeker hopping while it searches, dots
 * typed in while it edits, a runner round the edge while a command runs, a
 * sweep while it is on the web, three runners while its crew works, a slow
 * pulse while it waits, one fast runner while it tries again, and a ripple
 * falling inwards while it compacts.
 *
 * Every dot is a CSS animation of opacity and scale, so the display costs the
 * page no script; Reduce Motion holds a still frame of the same pattern.
 */
import { memo } from 'react';
import { CELLS, LOOKS, STYLES, type WorkKind } from './workPatterns';

export { kindOfTool, type WorkKind } from './workPatterns';

/** The dot display for a kind of work. */
export const WorkDots = memo(function WorkDots({ kind }: { kind: WorkKind }) {
  const styles = STYLES[kind];
  return (
    <span className={`wd is-${LOOKS[kind].motion}`} data-kind={kind} aria-hidden="true">
      {CELLS.map(({ index }) => {
        const style = styles[index];
        return style ? <i key={index} style={style} /> : <i key={index} className="off" />;
      })}
    </span>
  );
});
