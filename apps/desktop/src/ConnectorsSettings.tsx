import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { listen } from '@tauri-apps/api/event';
import { openWebUrl, safeWebUrl } from './openLink';
import { ProviderIcon } from './ProviderIcon';
import { SettingsGroup, SettingsMore, useSettingsSearching } from './settingsSearch';
import {
  added,
  connectorStatus,
  connectorsApi,
  connectorsCache,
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
} from './connectors';
import './connectors.css';

/** How often the page asks again while a connector connects or signs in. */
const SETTLING_POLL_MS = 1000;
/** Tools a list shows before "more". */
const TOOLS_SHOWN = 14;

/**
 * Settings → Connectors: the work tools (Linear, GitHub, Notion, Basecamp,
 * any MCP server) whose context agents can read and act on. Every click
 * shows its result at once; the host's answer then takes its place.
 */
export function ConnectorsSettings({ fail }: { fail(error: unknown): void }) {
  const [status, setStatus] = useState<ConnectorsStatus | null>(connectorsCache.get);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState('');
  // A token being typed outlives its form, which a pending row replaces.
  const [tokenDrafts, setTokenDrafts] = useState<Record<string, string>>({});
  // Answers from before a change still on its way would undo what it shows.
  const changing = useRef(0);
  const mounted = useRef(true);
  // What the page shows, for changes made between renders.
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
        if (!statusRef.current) setLoadError(problem(error));
        else console.debug('connectors: refresh failed', error);
      });

  useEffect(() => {
    mounted.current = true;
    void refresh();
    let stop: (() => void) | undefined;
    let gone = false;
    // A host that says its connectors changed; a window without one polls.
    try {
      void listen('river-pilot-connectors', () => void refresh())
        .then((unlisten) => {
          if (gone) unlisten();
          else stop = unlisten;
        })
        .catch((error: unknown) => console.debug('connectors: no change events', error));
    } catch (error) {
      console.debug('connectors: no change events', error);
    }
    return () => {
      gone = true;
      mounted.current = false;
      stop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While the host works on one (connecting, or a browser sign-in), ask again.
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
      return Object.fromEntries(Object.entries(errors).filter(([key]) => key !== id));
    });

  const signIn = (connector: Connector) => {
    clearRowError(connector.id);
    void change(
      patch(connector.id, { state: 'signing_in', pending: true, error: null }),
      () => connectorsApi.signIn(connector.id),
      rowError(connector.id),
    );
  };

  /**
   * Adds a connector, from a preset or by hand. One that signs in with the
   * browser starts signing in on the same click.
   */
  const add = async (
    preset: ConnectorPreset | null,
    fields: {
      name?: string;
      url?: string;
      auth?: ConnectorAuth;
      token?: string;
      clientId?: string;
    },
  ): Promise<boolean> => {
    setAddError('');
    const placeholder = pendingConnector(preset, fields.name || hostOf(fields.url) || 'Server');
    if (fields.auth) placeholder.auth = fields.auth;
    if (fields.auth && fields.auth !== 'oauth') placeholder.state = 'connecting';
    const before = statusRef.current;
    const next = await change(
      (current) => ({ ...current, connectors: [...current.connectors, placeholder] }),
      () => connectorsApi.add({ ...(preset ? { preset: preset.id } : {}), ...fields }),
      (message) => {
        if (mounted.current) setAddError(message);
      },
    );
    if (!next) return false;
    setAdding(null);
    const made = added(before, next);
    if (made?.auth === 'oauth' && made.state === 'signed_out') signIn(made);
    return true;
  };

  if (!status) {
    return (
      <SettingsGroup data-search-also="connectors mcp oauth">
        {loadError ? (
          <p className="connectors-load-error" role="alert">
            Couldn’t read your connectors: {loadError}{' '}
            <button type="button" className="subtle" onClick={() => void refresh()}>
              Try again
            </button>
          </p>
        ) : (
          <div className="connectors-skeleton" aria-busy="true" aria-label="Loading connectors">
            <span />
            <span />
          </div>
        )}
      </SettingsGroup>
    );
  }

  const toAdd = presetsToAdd(status);
  return (
    <>
      <SettingsGroup data-search-also="connectors mcp oauth linear github notion basecamp jira">
        <p className="muted connectors-intro">
          Connect the tools your team works in, so agents can bring issues, docs and projects into
          their work. Reads run on their own; a change, such as filing an issue, waits for you
          whenever Agent › Permissions asks first.
        </p>
        {status.connectors.length > 0 && (
          <div className="provider-list connectors-list">
            {status.connectors.map((connector) => (
              <ConnectorRow
                key={connector.id}
                connector={connector}
                preset={status.presets.find((preset) => preset.id === connector.preset)}
                open={open === connector.id}
                toggle={() =>
                  setOpen((current) => (current === connector.id ? null : connector.id))
                }
                error={rowErrors[connector.id]}
                signIn={() => signIn(connector)}
                cancel={() => {
                  clearRowError(connector.id);
                  void change(
                    patch(connector.id, { state: 'signed_out', signInUrl: null }),
                    () => connectorsApi.cancel(connector.id),
                    rowError(connector.id),
                  );
                }}
                setEnabled={(enabled) => {
                  clearRowError(connector.id);
                  void change(
                    patch(connector.id, {
                      enabled,
                      state: enabled ? 'connecting' : 'off',
                      tools: enabled ? connector.tools : [],
                    }),
                    () => connectorsApi.update({ id: connector.id, enabled }),
                    rowError(connector.id),
                  );
                }}
                reconnect={() => {
                  clearRowError(connector.id);
                  void change(
                    patch(connector.id, { state: 'connecting', error: null }),
                    () => connectorsApi.reconnect(connector.id),
                    rowError(connector.id),
                  );
                }}
                signOut={() => {
                  clearRowError(connector.id);
                  void change(
                    patch(connector.id, { state: 'signed_out', tools: [] }),
                    () => connectorsApi.signOut(connector.id),
                    rowError(connector.id),
                  );
                }}
                replaceToken={(token) =>
                  change(
                    patch(connector.id, { state: 'connecting', error: null }),
                    () => connectorsApi.update({ id: connector.id, token }),
                    rowError(connector.id),
                  ).then(Boolean)
                }
                setClientId={(clientId) =>
                  change(
                    patch(connector.id, { hasClientId: clientId !== '' }),
                    () => connectorsApi.update({ id: connector.id, clientId }),
                    rowError(connector.id),
                  ).then(Boolean)
                }
                remove={() => {
                  if (open === connector.id) setOpen(null);
                  void change(
                    (current) => ({
                      ...current,
                      connectors: current.connectors.filter((other) => other.id !== connector.id),
                    }),
                    () => connectorsApi.remove(connector.id),
                    (message) => {
                      fail(new Error(message));
                      rowError(connector.id)(message);
                    },
                  );
                }}
                openPage={(url) => void openWebUrl(url).catch(fail)}
              />
            ))}
          </div>
        )}
      </SettingsGroup>
      <SettingsGroup title="Add a connector" data-search-also="mcp server oauth token">
        <div className="provider-list connectors-add">
          {toAdd.map((preset) => (
            <AddRow
              key={preset.id}
              icon={<ProviderIcon preset={mark(preset)} name={preset.name} />}
              name={preset.name}
              about={preset.blurb}
              action={preset.auth === 'token' ? 'Add token' : 'Connect'}
              expanded={adding === preset.id}
              onAction={() => {
                setAddError('');
                if (preset.auth === 'token')
                  setAdding((current) => (current === preset.id ? null : preset.id));
                else void add(preset, {});
              }}
            >
              {preset.auth === 'token' && (
                <TokenForm
                  preset={preset}
                  token={tokenDrafts[preset.id] ?? ''}
                  setToken={(token) =>
                    setTokenDrafts((drafts) => ({ ...drafts, [preset.id]: token }))
                  }
                  error={addError}
                  submit={(token) => add(preset, { token })}
                  cancel={() => {
                    setAdding(null);
                    setAddError('');
                  }}
                  openPage={(url) => void openWebUrl(url).catch(fail)}
                />
              )}
            </AddRow>
          ))}
          <AddRow
            icon={<ProviderIcon preset={mark(undefined)} name="MCP server" />}
            name="Another MCP server"
            about="Any server that speaks MCP over HTTPS"
            action="Add"
            expanded={adding === 'custom'}
            onAction={() => {
              setAddError('');
              setAdding((current) => (current === 'custom' ? null : 'custom'));
            }}
          >
            <CustomForm
              error={addError}
              submit={(fields) => add(null, fields)}
              cancel={() => {
                setAdding(null);
                setAddError('');
              }}
            />
          </AddRow>
        </div>
        {adding === null && addError && (
          <p className="connectors-error" role="alert">
            {addError}
          </p>
        )}
      </SettingsGroup>
    </>
  );
}

/** A connector's logo as the provider tile draws one: its preset's, else a server. */
function mark(preset: ConnectorPreset | undefined) {
  return preset
    ? { icon: preset.icon, connect: 'key' as const }
    : { icon: undefined, connect: 'custom' as const };
}

function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function ConnectorRow({
  connector,
  preset,
  open,
  toggle,
  error,
  signIn,
  cancel,
  setEnabled,
  reconnect,
  signOut,
  replaceToken,
  setClientId,
  remove,
  openPage,
}: {
  connector: Connector;
  preset: ConnectorPreset | undefined;
  open: boolean;
  toggle(): void;
  error: string | undefined;
  signIn(): void;
  cancel(): void;
  setEnabled(enabled: boolean): void;
  reconnect(): void;
  signOut(): void;
  replaceToken(token: string): Promise<boolean>;
  setClientId(clientId: string): Promise<boolean>;
  remove(): void;
  openPage(url: string): void;
}) {
  const searching = useSettingsSearching();
  const shown = (open || searching) && !connector.pending;
  const detailsId = `connector-details-${connector.id}`;
  const { text, tone } = connectorStatus(connector);
  const [confirming, setConfirming] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) keep.current?.focus();
  }, [confirming]);
  // Closing the row drops a removal it was asking about.
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    if (!shown) setConfirming(false);
  }
  const action = connector.pending ? null : connector.state === 'signed_out' ? (
    <button type="button" className="primary" onClick={signIn}>
      Sign in
    </button>
  ) : connector.state === 'signing_in' ? (
    <button type="button" className="subtle" onClick={cancel}>
      Cancel
    </button>
  ) : connector.state === 'failed' && connector.auth !== 'oauth' ? (
    <button type="button" onClick={reconnect}>
      Try again
    </button>
  ) : connector.state === 'failed' ? (
    <button type="button" onClick={signIn}>
      Sign in again
    </button>
  ) : null;
  const signInPage = safeWebUrl(connector.signInUrl ?? undefined);
  const { reads, changes } = splitTools(connector.tools);
  return (
    <div
      className="provider-row connector-row"
      data-connector={connector.id}
      data-state={connector.state}
      data-open={shown || undefined}
      data-search={`${connector.name} ${connector.id}`}
      aria-busy={connector.pending || undefined}
    >
      <div
        className="provider-line"
        onClick={(event) => {
          if (!(event.target as Element).closest('button') && !connector.pending) toggle();
        }}
      >
        <button
          type="button"
          className="provider-summary"
          aria-expanded={shown}
          aria-controls={detailsId}
          disabled={connector.pending}
          onClick={toggle}
        >
          <ProviderIcon preset={mark(preset)} name={connector.name} />
          <span className="provider-title">
            <span className="provider-name">{connector.name}</span>
            <span className="provider-status connector-status" data-tone={tone} role="status">
              {text}
            </span>
          </span>
        </button>
        {action}
        <svg className="provider-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 4l4 4-4 4" />
        </svg>
      </div>
      {error && !shown && (
        <p className="connectors-error connector-row-error" role="alert">
          {error}
        </p>
      )}
      {shown && (
        <div className="connector-details" id={detailsId}>
          {error && (
            <p className="connectors-error" role="alert">
              {error}
            </p>
          )}
          {connector.state === 'failed' && connector.error && (
            <p className="connectors-error" role="alert">
              {connector.error}
            </p>
          )}
          {connector.state === 'signing_in' && signInPage && (
            <p className="muted">
              Finish on the page River Pilot opened in your browser.{' '}
              <a
                href={signInPage}
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  openPage(signInPage);
                }}
              >
                Open the page again
              </a>
            </p>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={connector.enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span>Agents can use {connector.name}</span>
          </label>
          {connector.state === 'connected' && connector.tools.length > 0 && (
            <div className="connector-tools">
              {reads.length > 0 && (
                <ToolList
                  label="Reads"
                  about="Runs without asking"
                  tools={reads}
                  connector={connector.name}
                />
              )}
              {changes.length > 0 && (
                <ToolList
                  label="Changes"
                  about="Asks first when Permissions do"
                  tools={changes}
                  connector={connector.name}
                />
              )}
            </div>
          )}
          {connector.auth === 'token' && (
            <TokenReplace name={connector.name} replace={replaceToken} />
          )}
          {connector.auth === 'oauth' && (
            <SettingsMore summary="Advanced" settings>
              <ClientIdField name={connector.name} has={connector.hasClientId} save={setClientId} />
            </SettingsMore>
          )}
          <p className="muted connector-url" title={connector.url}>
            {connector.url}
          </p>
          <div className="row connector-actions">
            {connector.enabled && connector.state !== 'signing_in' && (
              <button type="button" onClick={reconnect} disabled={connector.state === 'connecting'}>
                Reconnect
              </button>
            )}
            {connector.auth === 'oauth' && connector.state === 'connected' && (
              <button type="button" onClick={signOut}>
                Sign out
              </button>
            )}
            {confirming ? (
              <span
                className="connector-confirm"
                role="group"
                aria-label={`Remove ${connector.name}?`}
              >
                <span>Agents lose {connector.name}.</span>
                <button type="button" className="danger" onClick={remove}>
                  Remove
                </button>
                <button
                  type="button"
                  className="subtle"
                  ref={keep}
                  onClick={() => setConfirming(false)}
                >
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="subtle connector-remove"
                onClick={() => setConfirming(true)}
              >
                Remove…
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ToolList({
  label,
  about,
  tools,
  connector,
}: {
  label: string;
  about: string;
  tools: ConnectorTool[];
  connector: string;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? tools : tools.slice(0, TOOLS_SHOWN);
  const hidden = tools.length - shown.length;
  return (
    <section className="connector-tool-list" aria-label={`${connector} ${label.toLowerCase()}`}>
      <h5>
        {label} <span className="count">{tools.length}</span>
        <span className="muted">{about}</span>
      </h5>
      <ul>
        {shown.map((tool) => (
          <li
            key={tool.name}
            className={tool.title ? undefined : 'code'}
            title={tool.description || undefined}
          >
            {tool.title || tool.name}
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <button type="button" className="connector-more" onClick={() => setAll(true)}>
              {hidden} more
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

function AddRow({
  icon,
  name,
  about,
  action,
  expanded,
  onAction,
  children,
}: {
  icon: ReactNode;
  name: string;
  about: string;
  action: string;
  expanded: boolean;
  onAction(): void;
  children?: ReactNode;
}) {
  return (
    <div className="provider-row connector-add-row" data-open={expanded || undefined}>
      <div className="provider-line connector-add-line">
        {icon}
        <span className="provider-title">
          <span className="provider-name">{name}</span>
          <span className="provider-status">{about}</span>
        </span>
        <button type="button" aria-expanded={children ? expanded : undefined} onClick={onAction}>
          {action}
        </button>
      </div>
      {expanded && children && <div className="connector-add-form">{children}</div>}
    </div>
  );
}

/** Keeps Escape in a field from closing Settings: it closes the form instead. */
function escapeCloses(cancel: () => void) {
  return (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation();
    cancel();
  };
}

function TokenForm({
  preset,
  token,
  setToken,
  error,
  submit,
  cancel,
  openPage,
}: {
  preset: ConnectorPreset;
  token: string;
  setToken(token: string): void;
  error: string;
  submit(token: string): Promise<boolean>;
  cancel(): void;
  openPage(url: string): void;
}) {
  const [sending, setSending] = useState(false);
  const id = useId();
  const help = safeWebUrl(preset.tokenUrl);
  const send = async () => {
    if (!token.trim() || sending) return;
    setSending(true);
    const ok = await submit(token.trim());
    setSending(false);
    if (ok) setToken('');
  };
  return (
    <form
      className="connector-form"
      onKeyDown={escapeCloses(cancel)}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <label>
        <span>Token</span>
        <input
          type="password"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder={`Paste a ${preset.name} token`}
          aria-describedby={`${id}-help`}
          value={token}
          disabled={sending}
          onChange={(event) => setToken(event.target.value)}
        />
      </label>
      <p className="muted" id={`${id}-help`}>
        {preset.tokenHelp} It stays in a private file on this computer.{' '}
        {help && (
          <a
            href={help}
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault();
              openPage(help);
            }}
          >
            Make one on {preset.name}
          </a>
        )}
      </p>
      {error && (
        <p className="connectors-error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className="primary" disabled={!token.trim() || sending}>
          {sending ? 'Adding…' : `Add ${preset.name}`}
        </button>
        <button type="button" className="subtle" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function CustomForm({
  error,
  submit,
  cancel,
}: {
  error: string;
  submit(fields: {
    name?: string;
    url: string;
    auth: ConnectorAuth;
    token?: string;
    clientId?: string;
  }): Promise<boolean>;
  cancel(): void;
}) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [auth, setAuth] = useState<ConnectorAuth>('oauth');
  const [token, setToken] = useState('');
  const [clientId, setClientId] = useState('');
  const [sending, setSending] = useState(false);
  const id = useId();
  const host = hostOf(url.trim());
  const ready = /^https?:\/\//i.test(url.trim()) && (auth !== 'token' || token.trim() !== '');
  const send = async () => {
    if (!ready || sending) return;
    setSending(true);
    const ok = await submit({
      url: url.trim(),
      auth,
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(auth === 'token' ? { token: token.trim() } : {}),
      ...(auth === 'oauth' && clientId.trim() ? { clientId: clientId.trim() } : {}),
    });
    setSending(false);
    if (ok) {
      setUrl('');
      setName('');
      setToken('');
      setClientId('');
    }
  };
  return (
    <form
      className="connector-form"
      onKeyDown={escapeCloses(cancel)}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <label>
        <span>Server URL</span>
        <input
          type="url"
          autoFocus
          spellCheck={false}
          placeholder="https://mcp.example.com/mcp"
          aria-describedby={`${id}-url`}
          value={url}
          disabled={sending}
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      <p className="muted" id={`${id}-url`}>
        Its Streamable HTTP address, usually ending in /mcp.
      </p>
      <label>
        <span>Name</span>
        <input
          placeholder={host || 'Shown to you and to agents'}
          value={name}
          disabled={sending}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label>
        <span>Sign-in</span>
        <select
          value={auth}
          disabled={sending}
          onChange={(event) => setAuth(event.target.value as ConnectorAuth)}
        >
          <option value="oauth">In the browser (OAuth)</option>
          <option value="token">With a token</option>
          <option value="none">None</option>
        </select>
      </label>
      {auth === 'token' && (
        <label>
          <span>Token</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Sent as a Bearer token"
            value={token}
            disabled={sending}
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
      )}
      {auth === 'oauth' && (
        <details className="settings-more">
          <summary>Advanced</summary>
          <label>
            <span>Client ID</span>
            <input
              spellCheck={false}
              placeholder="Only for a server apps can’t register with"
              value={clientId}
              disabled={sending}
              onChange={(event) => setClientId(event.target.value)}
            />
          </label>
        </details>
      )}
      {error && (
        <p className="connectors-error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className="primary" disabled={!ready || sending}>
          {sending ? 'Adding…' : auth === 'oauth' ? 'Add and sign in' : 'Add server'}
        </button>
        <button type="button" className="subtle" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function TokenReplace({
  name,
  replace,
}: {
  name: string;
  replace(token: string): Promise<boolean>;
}) {
  const [token, setToken] = useState('');
  const [sending, setSending] = useState(false);
  return (
    <form
      className="connector-inline-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (!token.trim() || sending) return;
        setSending(true);
        void replace(token.trim()).then((ok) => {
          setSending(false);
          if (ok) setToken('');
        });
      }}
    >
      <label>
        <span>Token</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`New ${name} token`}
          placeholder="Saved. Paste a new one to replace it"
          value={token}
          disabled={sending}
          onChange={(event) => setToken(event.target.value)}
        />
      </label>
      <button type="submit" disabled={!token.trim() || sending}>
        {sending ? 'Replacing…' : 'Replace'}
      </button>
    </form>
  );
}

function ClientIdField({
  name,
  has,
  save,
}: {
  name: string;
  has: boolean;
  save(clientId: string): Promise<boolean>;
}) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const id = useId();
  return (
    <form
      className="connector-inline-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (sending) return;
        setSending(true);
        void save(value.trim()).then((ok) => {
          setSending(false);
          if (ok) setValue('');
        });
      }}
    >
      <label>
        <span>Client ID</span>
        <input
          spellCheck={false}
          aria-label={`${name} client ID`}
          aria-describedby={`${id}-help`}
          placeholder={
            has ? 'Saved. Enter another to replace it' : 'From the server’s developer settings'
          }
          value={value}
          disabled={sending}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <button type="submit" disabled={sending || (!value.trim() && !has)}>
        {value.trim() || !has ? 'Save' : 'Clear'}
      </button>
      <p className="muted" id={`${id}-help`}>
        Only for a server that doesn’t let apps register themselves. Sign in again after saving it.
      </p>
    </form>
  );
}
