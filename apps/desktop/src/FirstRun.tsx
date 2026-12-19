import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { claudeSignedInAs, ClaudeSignInPending, useClaudeAccount } from './ClaudeAccount';
import { HowItWorks } from './HowItWorks';
import { ThemePicker } from './ThemePicker';
import { WorkingFolder } from './WorkingFolder';
import riverPilotIcon from '../icon.png';

const steps = ['Folder', 'Appearance', 'Artifacts', 'Connect', 'First thread'] as const;

/**
 * How a step hands the window its way back. While setup is on screen the window's own Back, in
 * the title bar and on its shortcut, goes back a step with it; a step with no way back offers
 * none, and Back has nowhere to go.
 */
export const SetupBack = createContext<(back?: () => void) => void>(() => {});

/**
 * The setup wizard's steps, in order: the working folder, how the window
 * looks, sharing artifacts on claude.ai (optional), the provider check, then a
 * real first thread with an unmistakable success signal.
 */
export function SetupTrail({ step }: { step: (typeof steps)[number] }) {
  return (
    <div className="setup-nav">
      <ol className="setup-trail" aria-label="Setup steps">
        {steps.map((name) => (
          <li key={name} aria-current={name === step ? 'step' : undefined}>
            {name}
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * The setup wizard's frame, the same for every step: on one side the trail,
 * at the head where the workspace's tabs are once setup is over, and the
 * step's own content under it; on the other, how River Pilot works.
 */
export function SetupFrame({
  step,
  label,
  className,
  busy,
  back,
  children,
}: {
  /** Goes to the step before, from the window's Back (`SetupBack`); absent on the first step. */
  back?(): void;
  step: (typeof steps)[number];
  label: string;
  className?: string;
  busy?: boolean;
  children: ReactNode;
}) {
  const offer = useContext(SetupBack);
  // The window is told when there starts or stops being a way back, and calls the latest one.
  const way = useRef(back);
  useEffect(() => {
    way.current = back;
  });
  const has = !!back;
  useEffect(() => {
    offer(has ? () => way.current?.() : undefined);
    return () => offer(undefined);
  }, [offer, has]);
  return (
    <section
      className={className ? `first-run ${className}` : 'first-run'}
      aria-label={label}
      aria-busy={busy}
    >
      <div className="first-run-body">
        <div className="first-run-main">
          <SetupTrail step={step} />
          <div className="first-run-start">{children}</div>
        </div>
        <HowItWorks />
      </div>
    </section>
  );
}

/**
 * The wizard's first step: what River Pilot is, and the folder it needs. A folder
 * once chosen is shown, and only then is there a way on (`next`).
 */
export function FirstRun({
  current,
  suggested = '',
  next,
}: {
  /** The folder chosen so far; empty until there is one. */
  current: string;
  /** Where the folder dialog starts while none is chosen, such as the folder River Pilot was opened on. */
  suggested?: string;
  next(): void;
}) {
  return (
    <SetupFrame step="Folder" label="Workspace setup">
      <h2>
        <img src={riverPilotIcon} alt="" />
        River Pilot
      </h2>
      <p className="first-run-what">
        River Pilot runs coding agents on your projects. Each task is a thread: you write what you
        want, an agent does the work in your project folder, and it asks when it needs you.
      </p>
      <WorkingFolder
        current={current || suggested}
        chosen={current}
        firstRun
        after={
          current && (
            <button type="button" className="primary" onClick={next}>
              Continue
            </button>
          )
        }
      />
    </SetupFrame>
  );
}

/**
 * The wizard's second step: the theme. It applies as it is chosen, and
 * Settings has it afterwards, with the rest of the window's look.
 */
export function SetupAppearance({ back, next }: { back(): void; next(): void }) {
  return (
    <SetupFrame step="Appearance" label="Appearance setup" className="setup-appearance" back={back}>
      <h2>Choose a theme</h2>
      <ThemePicker />
      <p className="muted">Pointing at one tries it on. Settings › Appearance has more.</p>
      <div className="row">
        <button type="button" className="primary" onClick={next}>
          Continue
        </button>
      </div>
    </SetupFrame>
  );
}

/**
 * The wizard's third step, which can be skipped: signing in with Claude, only so Claude Code
 * publishes the artifacts agents make to claude.ai. It runs Claude Code's own sign-in in the
 * background, installing Claude Code first where it is missing; signing in turns publishing on.
 * Threads use the model the next step connects, whatever happens here.
 */
export function SetupArtifacts({
  publishing,
  back,
  next,
}: {
  /** Claude Code publishes artifacts to claude.ai already. */
  publishing: boolean;
  back(): void;
  next(): void;
}) {
  const account = useClaudeAccount();
  const { status, phase, error, perform } = account;
  const pending = !!status?.pending || phase === 'begin';
  const done = !!status?.signedIn && publishing && !pending;
  const failure = error || status?.error || '';
  const signedInAs = status?.signedIn ? claudeSignedInAs(status) : '';
  // Back while the browser has the sign-in cancels it first.
  const cancel = async () => {
    await perform('cancel');
  };
  const title = done
    ? 'Your artifacts go to claude.ai.'
    : pending
      ? status?.installing
        ? 'Installing Claude Code…'
        : 'Check your browser.'
      : failure
        ? 'Let’s try again.'
        : 'Share artifacts on claude.ai';
  const said = done
    ? `${signedInAs}. Each artifact an agent makes is published there and kept current, private until you share it.`
    : pending
      ? status?.installing
        ? 'Claude Code publishes your artifacts, and it isn’t on this computer yet. This takes a minute, then your browser opens to sign in.'
        : 'Sign in to Claude there. This page updates once you have.'
      : signedInAs
        ? `Claude Code on this computer is ${signedInAs.replace(/^Signed in/, 'signed in')}. Use it to publish each artifact an agent makes to claude.ai, private until you share it there.`
        : 'Agents make artifacts as they work: pages, plans and reports. Sign in with Claude to publish each one to claude.ai as well, private until you share it there.';
  return (
    <SetupFrame
      step="Artifacts"
      label="Artifacts setup"
      className="setup-artifacts"
      busy={pending}
      back={pending ? () => void cancel().then(back) : back}
    >
      <h2>{title}</h2>
      <p className="first-run-what" role="status">
        {said}
      </p>
      {!done && !pending && (
        <p className="setup-artifacts-only">
          Claude is used only to make and share artifacts. Your threads run on the model you connect
          next.
        </p>
      )}
      <ClaudeSignInPending account={account} />
      <div className="row">
        {done ? (
          <button type="button" className="primary" onClick={next}>
            Continue
          </button>
        ) : pending ? (
          <button type="button" disabled={phase !== null} onClick={() => void cancel()}>
            Cancel
          </button>
        ) : (
          <>
            <button
              type="button"
              className="primary"
              disabled={phase !== null}
              onClick={() => void perform('begin')}
            >
              {status?.signedIn ? 'Use Claude for artifacts' : 'Sign in with Claude'}
            </button>
            <button type="button" className="link" disabled={phase !== null} onClick={next}>
              Skip
            </button>
          </>
        )}
      </div>
      {!pending && !done && failure && <p className="setup-said">{failure}</p>}
    </SetupFrame>
  );
}
