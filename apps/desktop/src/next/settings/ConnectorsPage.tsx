import { listen } from '@tauri-apps/api/event';
import { useContext, useEffect, useRef, useState } from 'react';
import {
  added,
  connectorsCacheOn,
  connectorsOn,
  pendingConnector,
  presetsToAdd,
  problem,
  settling,
  splitTools,
  type Connector,
  type ConnectorAuth,
  type ConnectorPreset,
  type ConnectorsStatus,
  type ConnectorTool,
} from '../../connectors';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import { openSettings } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { CloudProviders } from './CloudMachines';
import { HostPicker, useSettingsHost } from './HostPicker';
import { Group, Row, Select, SettingsContext, Switch } from './parts';

/** How often the page asks again while a connector connects or signs in. */
const SETTLING_POLL_MS = 1000;
/** Tools a list shows before "N more". */
const TOOLS_SHOWN = 9;

const openPage = (url: string) => void openWebUrl(url).catch(reportUnscoped);

/**
 * Settings › Connectors, with the computer they are for picked first once another computer runs
 * threads for you: this one, or a linked host, whose agents then use them there. A sign-in for
 * one runs in this computer's browser and goes back to the host.
 */
export function ConnectorsPage() {
  const { hosts, host, name, waking, choose } = useSettingsHost('host_connectors');
  return (
    <>
      <HostPicker
        hosts={hosts}
        value={host ?? ''}
        waking={waking}
        label="Connectors on"
        onChange={choose}
      />
      <Connectors key={host ?? ''} host={host} hostName={name} />
    </>
  );
}

/**
 * The tools a team works in (Linear, GitHub, Notion, any MCP server), which agents read and act
 * in, signed in once on the computer they run on. Every click shows its result at once; the
 * host's answer then takes its place, and one it refuses is taken back.
 */
function Connectors({ host, hostName }: { host?: string; hostName: string }) {
  const [connectorsApi] = useState(() => connectorsOn(host));
  const [connectorsCache] = useState(() => connectorsCacheOn(host));
  const [status, setStatus] = useState<ConnectorsStatus | null>(connectorsCache.get);
  const [loadError, setLoadError] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  // Answers from before a change still on its way would undo what it shows.
  const changing = useRef(0);
  const mounted = useRef(true);
  const statusRef = useRef(status);

  const accept = (next: ConnectorsStatus) => {
    if (!mounted.current) return;
    connectorsCache.set(next);
    statusRef.current = next;
    setStatus(next);
    setLoadError('');
  };
  const refresh = () =>
    connectorsApi
      .list()
      .then((next) => {
        if (changing.current === 0) accept(next);
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        // The page says it could not read them; why goes to the debug log.
        console.debug('connectors: reading failed', error);
        if (!statusRef.current) setLoadError(problem(error));
      });

  useEffect(() => {
    mounted.current = true;
    void refresh();
    let stop: (() => void) | undefined;
    let gone = false;
    void listen('river-pilot-connectors', () => void refresh())
      .then((unlisten) => {
        if (gone) unlisten();
        else stop = unlisten;
      })
      .catch((error: unknown) => console.debug('connectors: no change events', error));
    return () => {
      gone = true;
      mounted.current = false;
      stop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While the host works on one (connecting, or a sign-in in the browser), ask again.
  const busy = settling(status);
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => void refresh(), SETTLING_POLL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);

  /** Shows `optimistic` now, sends `request`, and shows what the host says. */
  const change = async (
    optimistic: (current: ConnectorsStatus) => ConnectorsStatus,
    request: () => Promise<ConnectorsStatus>,
    onError: (message: string) => void,
  ): Promise<ConnectorsStatus | null> => {
    const before = statusRef.current;
    if (before) {
      statusRef.current = optimistic(before);
      setStatus(statusRef.current);
    }
    changing.current += 1;
    try {
      const next = await request();
      changing.current -= 1;
      accept(next);
      return next;
    } catch (error) {
      changing.current -= 1;
      if (mounted.current && before) {
        statusRef.current = before;
        setStatus(before);
      }
      onError(problem(error));
      return null;
    }
  };
  const patch = (id: string, fields: Partial<Connector>) => (current: ConnectorsStatus) => ({
    ...current,
    connectors: current.connectors.map((connector) =>
      connector.id === id ? { ...connector, ...fields } : connector,
    ),
  });
  const rowError = (id: string) => (message: string) =>
    mounted.current && setRowErrors((errors) => ({ ...errors, [id]: message }));
  const clearRowError = (id: string) =>
    setRowErrors((errors) => {
      if (!(id in errors)) return errors;
      const next = { ...errors };
      delete next[id];
      return next;
    });

  const act = (
    connector: Connector,
    fields: Partial<Connector>,
    request: () => Promise<ConnectorsStatus>,
  ) => {
    clearRowError(connector.id);
    void change(patch(connector.id, fields), request, rowError(connector.id));
  };
  const signIn = (connector: Connector) =>
    act(connector, { state: 'signing_in', pending: true, error: null }, () =>
      connectorsApi.signIn(connector.id),
    );

  /** Adds a connector; one that signs in with the browser starts signing in on the same click. */
  const add = async (
    preset: ConnectorPreset | null,
    fields: { name?: string; url?: string; auth?: ConnectorAuth; token?: string },
  ): Promise<boolean> => {
    setAddError('');
    const placeholder = pendingConnector(preset, fields.name || hostOf(fields.url) || 'Server');
    if (fields.auth) placeholder.auth = fields.auth;
    if (fields.auth && fields.auth !== 'oauth') placeholder.state = 'connecting';
    const before = statusRef.current;
    const next = await change(
      (current) => ({ ...current, connectors: [...current.connectors, placeholder] }),
      () => connectorsApi.add({ ...(preset ? { preset: preset.id } : {}), ...fields }),
      (message) => mounted.current && setAddError(message),
    );
    if (!next) return false;
    setAdding(null);
    const made = added(before, next);
    if (made) setFresh(made.id);
    if (made?.auth === 'oauth' && made.state === 'signed_out') signIn(made);
    return true;
  };

  if (!status)
    return (
      <div className="box conn-empty">
        <div className="bx">
          {loadError ? (
            <p role="status">
              {host ? `${hostName}’s connectors didn’t load.` : 'Your connectors didn’t load.'}{' '}
              <button className="link" type="button" onClick={() => void refresh()}>
                Try again
              </button>
            </p>
          ) : (
            <p className="conn-wait" aria-busy="true">
              <span className="spin sm" />
              {host ? `Asking ${hostName} for its connectors` : 'Reading your connectors'}
            </p>
          )}
        </div>
      </div>
    );

  const mine = status.connectors;
  const out = mine.filter((connector) => connector.state === 'signed_out').length;
  // The form being filled in stays while its connector is checked, so a refusal keeps the token.
  const free = new Set(presetsToAdd(status).map((preset) => preset.id));
  const toAdd = status.presets.filter((preset) => free.has(preset.id) || preset.id === adding);
  return (
    <>
      {mine.length ? (
        <Group
          title={host ? `Connected on ${hostName}` : 'Connected'}
          aside={`${mine.length} connected${out ? ` · ${out} signed out` : ''}`}
        >
          {mine.map((connector) => (
            <ConnectorCard
              key={connector.id}
              connector={connector}
              preset={status.presets.find((each) => each.id === connector.preset)}
              where={host ? hostName : 'this computer'}
              open={opened === connector.id}
              fresh={fresh === connector.id}
              error={rowErrors[connector.id]}
              onToggle={() => setOpened((id) => (id === connector.id ? null : connector.id))}
              onSignIn={() => signIn(connector)}
              onCancel={() =>
                act(connector, { state: 'signed_out', signInUrl: null }, () =>
                  connectorsApi.cancel(connector.id),
                )
              }
              onEnabled={(enabled) =>
                act(connector, { enabled, state: enabled ? connector.state : 'off' }, () =>
                  connectorsApi.update({ id: connector.id, enabled }),
                )
              }
              onReconnect={() =>
                act(connector, { state: 'connecting', pending: true, error: null }, () =>
                  connectorsApi.reconnect(connector.id),
                )
              }
              onSignOut={() =>
                act(connector, { state: 'signed_out', tools: [] }, () =>
                  connectorsApi.signOut(connector.id),
                )
              }
              onRemove={() => {
                clearRowError(connector.id);
                void change(
                  (current) => ({
                    ...current,
                    connectors: current.connectors.filter((each) => each.id !== connector.id),
                  }),
                  () => connectorsApi.remove(connector.id),
                  rowError(connector.id),
                );
              }}
            />
          ))}
        </Group>
      ) : (
        <div className="box conn-empty">
          <div className="bx">
            <p>
              <b>{host ? `Nothing connected on ${hostName} yet.` : 'Nothing connected yet.'}</b>{' '}
              Connect where your team keeps issues, docs and errors, and agents
              {host ? ` on ${hostName}` : ''} can bring them into their work.
            </p>
          </div>
        </div>
      )}
      <Group title={mine.length ? 'Add another' : 'Connect one'}>
        {toAdd.map((preset) => (
          <AddRow
            key={preset.id}
            preset={preset}
            open={adding === preset.id}
            error={adding === preset.id ? addError : ''}
            onOpen={() => {
              setAddError('');
              if (preset.auth === 'token') setAdding(preset.id);
              else void add(preset, {});
            }}
            onClose={() => setAdding(null)}
            onAdd={(fields) => add(preset, fields)}
          />
        ))}
        <AddRow
          preset={null}
          open={adding === 'custom'}
          error={adding === 'custom' ? addError : ''}
          onOpen={() => {
            setAddError('');
            setAdding('custom');
          }}
          onClose={() => setAdding(null)}
          onAdd={(fields) => add(null, fields)}
        />
      </Group>
      {!host && <CloudProviders />}
      <Permissions where={host ? hostName : undefined} />
    </>
  );
}

/** What agents may do in a connector: reads run, changes follow the user's orders. */
function Permissions({ where }: { where?: string }) {
  const policy = useApp((state) => state.config.policy);
  const asks = policy.edits === 'ask' || policy.shell === 'ask';
  return (
    <Group title="What agents may do">
      <Row
        id="connReads"
        title="Reads"
        about="Reading an issue, a page or an error runs on its own, and shows as a step in the thread."
      >
        <span className="badge">
          <Icon name="check" size={12} stroke={2.4} />
          Without asking
        </span>
      </Row>
      <Row
        id="connChanges"
        title="Changes"
        about={
          <>
            Filing an issue or writing a comment asks first whenever agents ask before an edit or a
            command.{' '}
            <button className="link" type="button" onClick={() => openSettings('agents')}>
              Change it in Agents
            </button>
          </>
        }
      >
        <span className={`badge${asks ? ' warn' : ''}`}>
          {asks ? 'Ask me first' : 'Without asking'}
        </span>
      </Row>
      <Row
        id="connKeep"
        title="Sign-ins"
        about={`Kept on ${where ?? 'this computer'} only. Agents use them through River Pilot and never see them.`}
      >
        <span className="badge">
          <Icon name="lock" size={12} />
          {where ?? 'This computer'}
        </span>
      </Row>
    </Group>
  );
}

/** A connector's tile: its preset's mark, or its first letter. */
export function Tile({
  name,
  preset,
  custom,
}: {
  name: string;
  preset?: ConnectorPreset;
  custom?: boolean;
}) {
  return (
    <span className="tile" aria-hidden="true">
      {preset?.icon ? (
        <svg viewBox="0 0 24 24" width="16" height="16">
          <path d={preset.icon} fill="currentColor" />
        </svg>
      ) : custom ? (
        <Icon name="server" size={16} />
      ) : (
        name.trim().charAt(0).toUpperCase()
      )}
    </span>
  );
}

/** Where a connector stands, in a few words with a dot. */
function StatusLine({ connector }: { connector: Connector }) {
  switch (connector.state) {
    case 'connected': {
      const count = connector.tools.length;
      return (
        <>
          <i className="cdot" />
          {count ? `Connected · ${count} ${count === 1 ? 'tool' : 'tools'}` : 'Connected'}
        </>
      );
    }
    case 'signing_in':
      return (
        <>
          <span className="spin sm" />
          {connector.pending
            ? 'Opening your browser…'
            : `Finish signing in to ${connector.name} in your browser`}
        </>
      );
    case 'connecting':
      return (
        <>
          <span className="spin sm" />
          {connector.pending ? 'Adding…' : 'Asking it for its tools'}
        </>
      );
    case 'signed_out':
      return (
        <>
          <i className="cdot is-warn" />
          Signed out
        </>
      );
    case 'failed':
      return (
        <>
          <i className="cdot is-bad" />
          {firstLine(connector.error) || 'Couldn’t connect'}
        </>
      );
    case 'off':
      return (
        <>
          <i className="cdot is-off" />
          Agents can’t use it
        </>
      );
  }
}

function ConnectorCard({
  connector,
  preset,
  where,
  open,
  fresh,
  error,
  onToggle,
  onSignIn,
  onCancel,
  onEnabled,
  onReconnect,
  onSignOut,
  onRemove,
}: {
  connector: Connector;
  preset?: ConnectorPreset;
  /** The computer it's kept on: "this computer", or a linked host's name. */
  where: string;
  open: boolean;
  fresh: boolean;
  error?: string;
  onToggle(): void;
  onSignIn(): void;
  onCancel(): void;
  onEnabled(enabled: boolean): void;
  onReconnect(): void;
  onSignOut(): void;
  onRemove(): void;
}) {
  const highlight = useContext(SettingsContext);
  const [removing, setRemoving] = useState(false);
  const [all, setAll] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const { reads, changes } = splitTools(connector.tools);
  const custom = !connector.preset;
  const name = connector.name;
  const signInUrl = connector.signInUrl && safeWebUrl(connector.signInUrl);
  const lit = highlight === 'connected' ? ' is-hi' : fresh ? ' is-new' : '';
  if (removing)
    return (
      <div className="ord srow conn is-ask" data-connector={connector.id} data-setting="connected">
        <div className="pa-top">
          <Tile name={name} preset={preset} custom={custom} />
          <div>
            <b>Remove {name}?</b>
            <small>
              Agents lose it, and its sign-in is deleted from {where}. Threads that read it keep
              what they read.
            </small>
          </div>
        </div>
        <div className="acts">
          <button className="btn sm ghost" type="button" onClick={() => setRemoving(false)}>
            Cancel
          </button>
          <button
            className="btn sm pri danger"
            type="button"
            onClick={() => {
              setRemoving(false);
              onRemove();
            }}
          >
            Remove
          </button>
        </div>
      </div>
    );
  return (
    <div
      className={`ord srow conn${open ? ' is-open' : ''}${lit}`}
      data-connector={connector.id}
      data-setting="connected"
      data-state={connector.state}
      aria-busy={connector.pending || undefined}
    >
      <div className="pa-top">
        <Tile name={name} preset={preset} custom={custom} />
        <div>
          <b>{name}</b>
          <small>
            <StatusLine connector={connector} />
          </small>
          {error && (
            <small className="conn-err" role="status">
              {error}
            </small>
          )}
        </div>
      </div>
      <span className="ctl2">
        {connector.state === 'signing_in' && !connector.pending && (
          <>
            {signInUrl && (
              <button className="link" type="button" onClick={() => openPage(signInUrl)}>
                Open it again
              </button>
            )}
            <button className="btn sm ghost" type="button" onClick={onCancel}>
              Cancel
            </button>
          </>
        )}
        {connector.state === 'signed_out' && connector.auth === 'oauth' && (
          <button className="btn sm pri" type="button" onClick={onSignIn}>
            Sign in
          </button>
        )}
        {connector.state === 'failed' && (
          <button className="btn sm ring" type="button" onClick={onReconnect}>
            Try again
          </button>
        )}
        <button
          className="sq-btn sm"
          type="button"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} ${name}’s tools`}
          onClick={onToggle}
        >
          <Icon name={open ? 'up' : 'down'} size={15} stroke={2} />
        </button>
      </span>
      {open && (
        <div className="conn-d">
          <div className="ord srow">
            <div>
              <b>Agents can use {name}</b>
              <small>Off, it stays signed in but no thread sees it.</small>
            </div>
            <Switch on={connector.enabled} label={`Agents can use ${name}`} onChange={onEnabled} />
          </div>
          {connector.state === 'connected' && connector.tools.length > 0 && (
            <div className="conn-tools">
              {reads.length > 0 && (
                <Tools
                  label="Reads"
                  about="Run on their own"
                  tools={all ? reads : reads.slice(0, TOOLS_SHOWN)}
                  more={all ? 0 : reads.length - TOOLS_SHOWN}
                  count={reads.length}
                  onMore={() => setAll(true)}
                />
              )}
              {changes.length > 0 && (
                <Tools
                  label="Changes"
                  about="Ask you first while your orders say so"
                  tools={changes}
                  more={0}
                  count={changes.length}
                />
              )}
            </div>
          )}
          <button
            className="conn-adv"
            type="button"
            aria-expanded={advanced}
            onClick={() => setAdvanced((shown) => !shown)}
          >
            <Icon name={advanced ? 'down' : 'right'} size={13} stroke={2} />
            Advanced
          </button>
          {advanced && (
            <div className="conn-advb">
              <div className="ev-row">
                <span>Address</span>
                <small className="mono">{connector.url}</small>
              </div>
              <div className="ev-row">
                <span>Signs in with</span>
                <small>
                  {connector.auth === 'token'
                    ? 'A token you pasted'
                    : connector.auth === 'none'
                      ? 'Nothing: it needs no sign-in'
                      : 'Your browser, then it refreshes on its own'}
                </small>
              </div>
              {connector.auth === 'oauth' && (
                <div className="ev-row">
                  <span>Client ID</span>
                  <small>
                    {connector.hasClientId
                      ? 'One you gave it'
                      : `Registered with ${name} when you connected`}
                  </small>
                </div>
              )}
            </div>
          )}
          <div className="acts">
            {connector.auth === 'oauth' ? (
              <>
                <button className="btn sm ring" type="button" onClick={onSignIn}>
                  Sign in again
                </button>
                {connector.state !== 'signed_out' && (
                  <button className="btn sm ghost" type="button" onClick={onSignOut}>
                    Sign out
                  </button>
                )}
              </>
            ) : connector.auth === 'token' ? (
              <span className="muted">To change its token, remove it and add it again.</span>
            ) : null}
            <span className="grow" />
            <button className="btn sm ghost danger" type="button" onClick={() => setRemoving(true)}>
              Remove…
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Tools({
  label,
  about,
  tools,
  count,
  more,
  onMore,
}: {
  label: string;
  about: string;
  tools: readonly ConnectorTool[];
  count: number;
  more: number;
  onMore?(): void;
}) {
  return (
    <>
      <p>
        <b>{label}</b>
        <span className="n">{count}</span>
        <span>{about}</span>
      </p>
      <div className="chips">
        {tools.map((tool) => (
          <span key={tool.name} className="chip mono" title={tool.description || undefined}>
            {tool.name}
          </span>
        ))}
        {more > 0 && (
          <button className="chip more" type="button" onClick={onMore}>
            {more} more
          </button>
        )}
      </div>
    </>
  );
}

/** One connector to add: a preset (Connect, or Add token) or any MCP server by its address. */
function AddRow({
  preset,
  open,
  error,
  onOpen,
  onClose,
  onAdd,
}: {
  preset: ConnectorPreset | null;
  open: boolean;
  error: string;
  onOpen(): void;
  onClose(): void;
  onAdd(fields: {
    name?: string;
    url?: string;
    auth?: ConnectorAuth;
    token?: string;
  }): Promise<boolean>;
}) {
  const highlight = useContext(SettingsContext);
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [auth, setAuth] = useState<ConnectorAuth>('oauth');
  const [busy, setBusy] = useState(false);
  const title = preset?.name ?? 'Another MCP server';
  const lit = highlight === 'addConnector' ? ' is-hi' : '';
  const submit = (fields: Parameters<typeof onAdd>[0]) => {
    setBusy(true);
    void onAdd(fields).finally(() => setBusy(false));
  };
  const tile = <Tile name={title} preset={preset ?? undefined} custom={!preset} />;
  if (open && preset?.auth === 'token') {
    const help = preset.tokenUrl && safeWebUrl(preset.tokenUrl);
    return (
      <div
        className={`ord srow prov-add is-open${lit}`}
        data-add={preset.id}
        data-setting="addConnector"
      >
        <div className="pa-top">
          {tile}
          <div>
            <b>{title}</b>
            <small>
              {preset.tokenHelp ?? 'Paste a token for it.'} It’s checked before it’s saved.
            </small>
          </div>
        </div>
        <form
          className="keyrow"
          onSubmit={(event) => {
            event.preventDefault();
            if (token.trim().length > 8 && !busy) submit({ token: token.trim() });
          }}
        >
          <label className="key">
            <Icon name="key" size={15} />
            <input
              type="password"
              value={token}
              placeholder="Paste the token"
              aria-label={`${title} token`}
              spellCheck={false}
              autoComplete="off"
              autoFocus
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <button className="btn sm pri" type="submit" disabled={token.trim().length <= 8 || busy}>
            {busy ? (
              <>
                <span className="spin sm" />
                Checking
              </>
            ) : (
              'Check token'
            )}
          </button>
          <button className="btn sm ghost" type="button" onClick={onClose}>
            Cancel
          </button>
        </form>
        {error && (
          <small className="conn-err" role="status">
            {error}
          </small>
        )}
        {help && (
          <button className="link srow-note" type="button" onClick={() => openPage(help)}>
            Make one on {title}
            <Icon name="external" size={12} />
          </button>
        )}
      </div>
    );
  }
  if (open && !preset) {
    const address = url.trim();
    const valid = /^https:\/\/\S+\.\S+/.test(address);
    return (
      <div
        className={`ord srow prov-add is-open${lit}`}
        data-add="custom"
        data-setting="addConnector"
      >
        <div className="pa-top">
          {tile}
          <div>
            <b>Another MCP server</b>
            <small>River Pilot asks it for its tools before anything is saved.</small>
          </div>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || busy) return;
            submit({
              name: name.trim() || undefined,
              url: address,
              auth,
              ...(auth === 'token' ? { token: token.trim() } : {}),
            });
          }}
        >
          <div className="conn-form">
            <label>
              <span>Name</span>
              <input
                className="fld"
                value={name}
                placeholder="Docs search"
                spellCheck={false}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label>
              <span>Address</span>
              <input
                className="fld mono"
                value={url}
                placeholder="https://"
                spellCheck={false}
                autoComplete="off"
                autoFocus
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            <label>
              <span>Signs in</span>
              <Select<ConnectorAuth>
                label="How it signs in"
                value={auth}
                options={[
                  ['oauth', 'In the browser'],
                  ['token', 'With a token'],
                  ['none', 'No sign-in'],
                ]}
                onChange={setAuth}
              />
            </label>
          </div>
          {auth === 'token' && (
            <label className="key conn-tok">
              <Icon name="key" size={15} />
              <input
                type="password"
                value={token}
                placeholder="Paste the token"
                aria-label="Token"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
          )}
          {error && (
            <small className="conn-err" role="status">
              {error}
            </small>
          )}
          <div className="acts">
            <button
              className="btn sm pri"
              type="submit"
              disabled={!valid || busy || (auth === 'token' && token.trim().length < 8)}
            >
              {busy ? (
                <>
                  <span className="spin sm" />
                  Adding
                </>
              ) : (
                'Add server'
              )}
            </button>
            <button className="btn sm ghost" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    );
  }
  return (
    <div
      className={`ord srow conn${lit}`}
      data-add={preset?.id ?? 'custom'}
      data-setting="addConnector"
    >
      <div className="pa-top">
        {tile}
        <div>
          <b>{title}</b>
          <small>{preset?.blurb ?? 'Any server that speaks MCP over HTTPS'}</small>
        </div>
      </div>
      <button className="btn sm ring" type="button" onClick={onOpen}>
        {!preset ? 'Add' : preset.auth === 'token' ? 'Add token' : 'Connect'}
      </button>
    </div>
  );
}

function firstLine(text: string | null | undefined): string {
  return (text ?? '').split('\n')[0].trim();
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}
