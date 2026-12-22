import { useEffect, useState } from 'react';
import { ParticleMark, useChiefMoodNow, type Mood } from '../ui/chief';

/** How long the mark stays amber, then a tick, once the last card goes. */
const CALL_MS = 450;
const TICK_MS = 2600;

/** What the Chief shows here: its own mood, or its crew at work while it rests. */
function pose(mood: Mood, working: number): Mood {
  // It calls for the user nowhere on a page that says nothing needs them.
  if (mood === 'wait') return 'rest';
  return mood === 'rest' && working ? 'work' : mood;
}

/**
 * Needs you with nothing in it: the Chief keeps the page, doing what it is doing. When the
 * user has just cleared the last card (`cleared`), the amber mark that was calling them lets
 * go, makes a tick, and goes back to work.
 */
export function AllClear({ working, cleared }: { working: number; cleared: boolean }) {
  const mood = useChiefMoodNow();
  const [step, setStep] = useState<Mood | undefined>(cleared ? 'wait' : undefined);
  useEffect(() => {
    if (step !== 'wait' && step !== 'done') return;
    const timer = window.setTimeout(
      () => setStep(step === 'wait' ? 'done' : undefined),
      step === 'wait' ? CALL_MS : TICK_MS,
    );
    return () => window.clearTimeout(timer);
  }, [step]);
  return (
    <div className="th-body">
      <div className="all-clear">
        <ParticleMark mood={step ?? pose(mood, working)} size={200} />
        <h2>{cleared ? 'That’s everything' : 'Nothing needs you'}</h2>
        <p>
          {working > 0 && (
            <>
              {working === 1 ? '1 thread is' : `${working} threads are`} working.
              <br />
            </>
          )}
          I’ll bring you anything that needs your call.
        </p>
      </div>
    </div>
  );
}
