import { useState } from 'react';
import { problem } from '../../connectors';
import { thisComputer } from '../data/cloud';
import {
  connectedProviders,
  sizeWords,
  startMachine,
  useMachines,
  type MachineSizeId,
} from '../data/machines';
import { openSettings } from '../data/route';
import { Sheet } from '../ui/Sheet';

/**
 * Starts a cloud machine: at which of the connected providers, how big, and where it stops
 * spending. The choice of provider is the user's: with several and no default, none is picked.
 */
export function NewMachineSheet({
  provider: asked,
  onStarted,
  close,
}: {
  /** The provider it was opened from. */
  provider?: string;
  /** Told once the machine is on its way. */
  onStarted?(name: string): void;
  close(): void;
}) {
  const status = useMachines((each) => each);
  const providers = connectedProviders(status);
  const [picked, setPicked] = useState('');
  const [sizeId, setSizeId] = useState<MachineSizeId>('small');
  const [limit, setLimit] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const wanted =
    picked || asked || status?.default || (providers.length === 1 ? providers[0].id : '');
  const provider = providers.find((each) => each.id === wanted);
  const size = status?.sizes.find((each) => each.id === sizeId);
  const dollars = provider?.limits && limit ? Number(limit) : undefined;
  const ready = !!provider && !!size && (dollars === undefined || dollars >= 1);
  const others =
    status?.providers
      .filter((each) => !each.account && !each.unavailable)
      .map((each) => each.name) ?? [];
  const connect = () => {
    close();
    openSettings('connectors');
  };
  const start = () => {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    startMachine(provider.id, size, dollars).then(
      (name) => {
        close();
        onStarted?.(name);
      },
      (failure: unknown) => {
        setBusy(false);
        setError(problem(failure));
      },
    );
  };
  return (
    <Sheet
      title="New cloud machine"
      about="A computer on your own account, for your threads to run on. It sleeps when nothing runs there and wakes when you use it."
      className="sm"
      close={close}
    >
      <form
        className="sh-form mc-form"
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
      >
        <div className="sh-fld">
          <span id="mc-where">Where</span>
          <div className="seg sl-pre" role="radiogroup" aria-labelledby="mc-where">
            {providers.map((each) => (
              <button
                key={each.id}
                className={each.id === provider?.id ? 'is-on' : ''}
                type="button"
                role="radio"
                aria-checked={each.id === provider?.id}
                onClick={() => setPicked(each.id)}
              >
                {each.name}
              </button>
            ))}
          </div>
          <small>
            {provider ? provider.cost : 'Pick where it runs.'}
            {others.length > 0 && (
              <>
                {' '}
                <button className="link" type="button" onClick={connect}>
                  Connect {others.join(' or ')}
                </button>
              </>
            )}
          </small>
        </div>
        <div className="sh-fld">
          <span id="mc-size">Size</span>
          <div className="seg sl-pre" role="radiogroup" aria-labelledby="mc-size">
            {status?.sizes.map((each) => (
              <button
                key={each.id}
                className={each.id === sizeId ? 'is-on' : ''}
                type="button"
                role="radio"
                aria-checked={each.id === sizeId}
                onClick={() => setSizeId(each.id)}
              >
                {sizeWords(each)}
              </button>
            ))}
          </div>
          {provider && <small>A bigger one costs more while a thread works on it.</small>}
        </div>
        {provider?.limits && (
          <label className="sh-fld">
            <span>Spend at most, in dollars a month</span>
            <input
              className="fld"
              inputMode="numeric"
              value={limit}
              placeholder="No limit"
              onChange={(event) => setLimit(event.target.value.replace(/\D/g, '').slice(0, 5))}
            />
            <small>{provider.name} stops the machine there.</small>
          </label>
        )}
        <p className="mc-note">
          Your keys stay on {thisComputer()}, so set up its models in Settings once it’s ready.
          Threads there run in a sandbox and can’t read its keys. They can’t use private
          repositories or push to GitHub until you allow it there.
        </p>
        {error && (
          <p className="sh-err" role="alert">
            {error}
          </p>
        )}
        <footer className="sh-f">
          <span />
          <button className="btn ghost" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn pri" type="submit" data-first disabled={!ready} aria-busy={busy}>
            {busy && <span className="spin sm" />}
            {busy ? 'Starting…' : 'Start machine'}
          </button>
        </footer>
      </form>
    </Sheet>
  );
}
