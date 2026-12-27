import { useContext, useRef, useState } from 'react';
import { problem } from '../../connectors';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import {
  connectedProviders,
  connectProvider,
  deleteMachine,
  disconnectProvider,
  setDefaultProvider,
  sizeWords,
  sleepMachine,
  useMachines,
  wakeMachine,
  type Machine,
  type MachineAccount,
  type MachineProvider,
} from '../data/machines';
import { openSettings } from '../data/route';
import { NewMachineSheet } from '../pages/NewMachineSheet';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { setUpHost } from './HostPicker';
import { Group, Row, Select, SettingsContext } from './parts';

const threadsWord = (count: number) => `${count} ${count === 1 ? 'thread' : 'threads'}`;

/**
 * Settings › Connectors, "Cloud machines": where River Pilot may start computers for the user's
 * threads, each connected with a key to their own account. The machines themselves are under
 * Computers and phones, with every other computer.
 */
export function CloudProviders() {
  const status = useMachines((each) => each);
  const [making, setMaking] = useState<string | null>(null);
  if (!status) return null;
  const connected = connectedProviders(status);
  return (
    <>
      <Group title="Cloud machines">
        {status.providers.map((provider) => (
          <ProviderRow
            key={provider.id}
            provider={provider}
            machines={status.machines.filter((machine) => machine.provider === provider.id)}
            onStart={() => setMaking(provider.id)}
          />
        ))}
        {connected.length > 1 && (
          <Row
            id="machineDefault"
            title="Start new machines on"
            about="The Chief uses it too when you ask for a machine and don’t say where."
          >
            <Select
              label="Where new machines start"
              value={status.default ?? ''}
              options={[
                ['', 'Ask each time'],
                ...connected.map((provider) => [provider.id, provider.name] as const),
              ]}
              onChange={(id) => void setDefaultProvider(id || null).catch(reportUnscoped)}
            />
          </Row>
        )}
      </Group>
      {making && <NewMachineSheet provider={making} close={() => setMaking(null)} />}
    </>
  );
}

function ProviderRow({
  provider,
  machines,
  onStart,
}: {
  provider: MachineProvider;
  machines: readonly Machine[];
  onStart(): void;
}) {
  const highlight = useContext(SettingsContext);
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const { id, name, account } = provider;
  const lit = highlight === 'cloudMachines' ? ' is-hi' : '';
  const tile = (
    <span className="tile" aria-hidden="true">
      {name.charAt(0)}
    </span>
  );
  if (open && !account)
    return <KeyForm provider={provider} tile={tile} lit={lit} close={() => setOpen(false)} />;
  if (asking)
    return (
      <div
        key="ask"
        className="ord srow conn is-ask"
        data-machines={id}
        data-setting="cloudMachines"
      >
        <div className="pa-top">
          {tile}
          <div>
            <b>Disconnect {name}?</b>
            <small>River Pilot forgets its key and starts no more machines there.</small>
          </div>
        </div>
        <div className="acts">
          <button className="btn sm ghost" type="button" autoFocus onClick={() => setAsking(false)}>
            Cancel
          </button>
          <button
            className="btn sm pri danger"
            type="button"
            onClick={() => {
              setAsking(false);
              disconnectProvider(id).catch((failure: unknown) => setError(problem(failure)));
            }}
          >
            Disconnect
          </button>
        </div>
      </div>
    );
  const starting = machines.find((machine) => machine.state === 'starting');
  const running = machines.filter((machine) => !machine.problem).length;
  return (
    <div
      key="row"
      className={`ord srow conn${lit}`}
      data-machines={id}
      data-setting="cloudMachines"
    >
      <div className="pa-top">
        {tile}
        <div>
          <b>{name}</b>
          <small>
            {provider.unavailable ? (
              provider.unavailable
            ) : !account ? (
              provider.blurb
            ) : starting ? (
              <>
                <span className="spin sm" />
                {starting.name} · {starting.step ?? 'Almost ready'}
              </>
            ) : (
              <>
                <i className="cdot" />
                Connected to {account}
                {running > 0 && ` · ${running} ${running === 1 ? 'machine' : 'machines'}`}
              </>
            )}
          </small>
          {error && (
            <small className="conn-err" role="status">
              {error}
            </small>
          )}
        </div>
      </div>
      {provider.unavailable ? (
        <span className="badge">Not yet</span>
      ) : account ? (
        <span className="ctl2">
          {machines.length > 0 ? (
            <button
              className="btn sm ghost"
              type="button"
              onClick={() => openSettings('computers')}
            >
              See {machines.length === 1 ? 'it' : 'them'}
            </button>
          ) : (
            <button
              className="btn sm ghost"
              type="button"
              onClick={() => {
                setError('');
                setAsking(true);
              }}
            >
              Disconnect…
            </button>
          )}
          <button className="btn sm ring" type="button" onClick={onStart}>
            New machine
          </button>
        </span>
      ) : (
        <button className="btn sm ring" type="button" onClick={() => setOpen(true)}>
          Add key
        </button>
      )}
    </div>
  );
}

/** Where the user's key for a provider goes in, and which account when it reaches several. */
function KeyForm({
  provider,
  tile,
  lit,
  close,
}: {
  provider: MachineProvider;
  tile: React.ReactNode;
  lit: string;
  close(): void;
}) {
  const [key, setKey] = useState('');
  const [accounts, setAccounts] = useState<MachineAccount[]>([]);
  const [account, setAccount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const link = safeWebUrl(provider.keyUrl);
  const ready = key.trim().length >= 8 && !busy;
  const submit = () => {
    if (!ready) return;
    setBusy(true);
    setError('');
    connectProvider(provider.id, key.trim(), account || undefined).then(
      (choose) => {
        setBusy(false);
        if (!choose.length) return close();
        setAccounts(choose);
        setAccount(choose[0].id);
      },
      (failure: unknown) => {
        setBusy(false);
        setError(problem(failure));
      },
    );
  };
  return (
    <div
      className={`ord srow prov-add is-open${lit}`}
      data-machines={provider.id}
      data-setting="cloudMachines"
    >
      <div className="pa-top">
        {tile}
        <div>
          <b>{provider.name}</b>
          <small>
            {accounts.length
              ? 'This key reaches more than one account. Pick the one that pays for machines.'
              : `${provider.keyHelp} It’s kept on this computer, never on a machine.`}
          </small>
        </div>
      </div>
      <form
        className="keyrow"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {accounts.length ? (
          <Select
            label="Account"
            value={account}
            options={accounts.map((each) => [each.id, each.name] as const)}
            onChange={setAccount}
          />
        ) : (
          <label className="key">
            <Icon name="key" size={15} />
            <input
              type="password"
              value={key}
              placeholder="Paste the key"
              aria-label={`${provider.name} key`}
              spellCheck={false}
              autoComplete="off"
              autoFocus
              onChange={(event) => setKey(event.target.value)}
            />
          </label>
        )}
        <button className="btn sm pri" type="submit" disabled={!ready}>
          {busy ? (
            <>
              <span className="spin sm" />
              Checking
            </>
          ) : accounts.length ? (
            'Use this one'
          ) : (
            'Check key'
          )}
        </button>
        <button className="btn sm ghost" type="button" onClick={close}>
          Cancel
        </button>
      </form>
      {error && (
        <small className="conn-err" role="status">
          {error}
        </small>
      )}
      <small className="mc-cost">{provider.cost} Billed by them, to you.</small>
      {link && !accounts.length && (
        <button
          className="link srow-note"
          type="button"
          onClick={() => void openWebUrl(link).catch(reportUnscoped)}
        >
          Make one on {provider.name}
          <Icon name="external" size={12} />
        </button>
      )}
    </div>
  );
}

/** The cloud machines, with the other computers: how each is, sleeping and waking it, deleting it. */
export function MachineRows() {
  const status = useMachines((each) => each);
  const highlight = useContext(SettingsContext);
  const [making, setMaking] = useState(false);
  if (!status) return null;
  const connected = connectedProviders(status).length > 0;
  return (
    <>
      {status.machines.map((machine) => (
        <MachineRow
          key={machine.name}
          machine={machine}
          at={status.providers.find((each) => each.id === machine.provider)?.name ?? ''}
        />
      ))}
      <div
        className={`ord srow mc-new${highlight === 'machine-new' ? ' is-hi' : ''}`}
        data-setting="machine-new"
      >
        <button
          className="btn sm ring"
          type="button"
          onClick={() => (connected ? setMaking(true) : openSettings('connectors'))}
        >
          <Icon name="plus" size={14} stroke={2} />
          New cloud machine
        </button>
        {!connected && (
          <small>
            Connect{' '}
            {status.providers
              .filter((each) => !each.unavailable)
              .map((each) => each.name)
              .join(' or ')}{' '}
            first, in Connectors.
          </small>
        )}
      </div>
      {making && <NewMachineSheet close={() => setMaking(false)} />}
    </>
  );
}

/** How a machine is, in a few words. */
function stateWords(machine: Machine): string {
  switch (machine.state) {
    case 'starting':
      return `${machine.step ?? 'Almost ready'}…`;
    case 'awake':
      return machine.working
        ? `Awake · ${threadsWord(machine.working)} working`
        : 'Awake · sleeps by itself when nothing runs';
    case 'asleep':
      return 'Asleep · wakes when you use it';
    case 'waking':
      return 'Waking…';
    case 'sleeping':
      return 'Going to sleep…';
    case 'deleting':
      return 'Deleting…';
    case 'failed':
      return machine.problem ?? 'It can’t be used';
    case 'unknown':
      return 'Asking how it is…';
  }
}

const UNDER_WAY: readonly Machine['state'][] = ['starting', 'waking', 'sleeping', 'deleting'];

function MachineRow({ machine, at }: { machine: Machine; at: string }) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const { name, state, host } = machine;
  const underWay = UNDER_WAY.includes(state);
  const act = (work: Promise<unknown>) => {
    setOpen(false);
    setError('');
    work.catch((failure: unknown) => setError(problem(failure)));
  };
  if (deleting)
    return (
      <div key="ask" className="ord srow is-ask" data-machine={name}>
        <div>
          <b>Delete {name}?</b>
          <small>
            {machine.threads
              ? `Its ${threadsWord(machine.threads)} and their files go with it${machine.working ? `, and ${machine.working} still ${machine.working === 1 ? 'works' : 'work'}` : ''}. Bring back what you want to keep first.`
              : `Everything on it goes, and ${at} stops charging for it.`}
          </small>
        </div>
        <span className="ctl2 btns">
          <button
            className="btn sm ghost"
            type="button"
            autoFocus
            onClick={() => setDeleting(false)}
          >
            Cancel
          </button>
          <button
            className="btn sm ring danger"
            type="button"
            onClick={() => {
              setDeleting(false);
              act(deleteMachine(name));
            }}
          >
            Delete
          </button>
        </span>
      </div>
    );
  const usable = !!host && (state === 'awake' || state === 'asleep');
  return (
    <div key="row" className="ord srow" data-machine={name} data-state={state}>
      <div>
        <b>
          <span className="pa-top">
            <span className="ord-i">
              <Icon name="cloud" size={16} />
            </span>
            <bdi>{name}</bdi>
          </span>
        </b>
        <small>
          <span className={state === 'failed' ? 'mc-bad' : undefined} role="status">
            {stateWords(machine)}
          </span>
          {state !== 'failed' && (
            <>
              {' · '}
              {at}, {sizeWords(machine.size)}
              {machine.limit ? `, stops at $${machine.limit} a month` : ''}
              {usable && ` · ${machine.threads ? threadsWord(machine.threads) : 'no threads'} here`}
            </>
          )}
          {usable && !machine.threads && (
            <span className="mc-next">
              It has no keys of its own.{' '}
              <button className="link" type="button" onClick={() => setUpHost('models', host)}>
                Set up its models
              </button>
            </span>
          )}
          {error && (
            <span className="conn-err" role="status">
              {error}
            </span>
          )}
        </small>
      </div>
      <span className="ctl2 btns">
        {underWay && <span className="spin sm" aria-label="Working" />}
        {state === 'asleep' && (
          <button className="btn sm ghost" type="button" onClick={() => act(wakeMachine(name))}>
            Wake
          </button>
        )}
        {state === 'awake' && !machine.working && (
          <button className="btn sm ghost" type="button" onClick={() => act(sleepMachine(name))}>
            Sleep
          </button>
        )}
        {state === 'failed' && (
          <button className="btn sm ghost" type="button" onClick={() => setDeleting(true)}>
            Delete…
          </button>
        )}
        {!underWay && state !== 'failed' && (
          <span className="th-mn" ref={wrap}>
            <button
              className={`sq-btn${open ? ' is-on' : ''}`}
              type="button"
              aria-label={`More for ${name}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen((now) => !now)}
            >
              <Icon name="more" size={16} />
            </button>
            {open && (
              <div className="menu-pop th-pop hst-pop" role="menu" aria-label={name}>
                {usable && (
                  <>
                    <button role="menuitem" type="button" onClick={() => setUpHost('models', host)}>
                      <Icon name="cpu" size={15} />
                      <span>Set up its models</span>
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      onClick={() => setUpHost('connectors', host)}
                    >
                      <Icon name="plug" size={15} />
                      <span>Set up its connectors</span>
                    </button>
                    <hr />
                  </>
                )}
                <button
                  className="danger"
                  role="menuitem"
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setDeleting(true);
                  }}
                >
                  <Icon name="trash" size={15} />
                  <span>Delete…</span>
                </button>
              </div>
            )}
          </span>
        )}
      </span>
    </div>
  );
}
