import { backend } from './api';

/** Where a connector is, as the host reports it (`registry::Phase`). */
export type ConnectorState =
  'off' | 'signed_out' | 'signing_in' | 'connecting' | 'connected' | 'failed';

export type ConnectorAuth = 'oauth' | 'token' | 'none';

export interface ConnectorTool {
  name: string;
  title?: string;
  description: string;
  /** The server says it changes nothing: agents run it without asking. */
  readOnly: boolean;
}

/** One connector as Settings shows it; the host never sends its token. */
export interface Connector {
  id: string;
  name: string;
  preset?: string | null;
  url: string;
  auth: ConnectorAuth;
  enabled: boolean;
  state: ConnectorState;
  error?: string | null;
  tools: ConnectorTool[];
  /** While signing in: the page the browser was sent to. */
  signInUrl?: string | null;
  hasClientId: boolean;
  /** Shown before the host has answered: no request has made it yet. */
  pending?: boolean;
}

export interface ConnectorPreset {
  id: string;
  name: string;
  blurb: string;
  url: string;
  auth: ConnectorAuth;
  /** One SVG path on a 24×24 grid. */
  icon: string;
  tokenHelp?: string;
  tokenUrl?: string;
}

export interface ConnectorsStatus {
  connectors: Connector[];
  presets: ConnectorPreset[];
}

/** What the host sent, with lists where a host without connectors sent none. */
function listed(answer: Partial<ConnectorsStatus> | null | undefined): ConnectorsStatus {
  return {
    connectors: Array.isArray(answer?.connectors) ? answer.connectors : [],
    presets: Array.isArray(answer?.presets) ? answer.presets : [],
  };
}

const call = (method: string, params: object) =>
  backend<Partial<ConnectorsStatus> | null>(method, params).then(listed);

const connectorsMethods = (
  call: (method: string, params: object) => Promise<ConnectorsStatus>,
) => ({
  list: () => call('connectors', {}),
  add: (params: {
    preset?: string;
    name?: string;
    url?: string;
    auth?: ConnectorAuth;
    token?: string;
    clientId?: string;
  }) => call('connector_add', params),
  update: (params: {
    id: string;
    enabled?: boolean;
    name?: string;
    token?: string;
    clientId?: string;
  }) => call('connector_update', params),
  remove: (id: string) => call('connector_remove', { id }),
  signIn: (id: string) => call('connector_sign_in', { id }),
  cancel: (id: string) => call('connector_cancel', { id }),
  signOut: (id: string) => call('connector_sign_out', { id }),
  reconnect: (id: string) => call('connector_reconnect', { id }),
});

/**
 * `connectorsApi` for the linked host `host` names, whose connectors live in its own data and
 * whose sign-ins this computer's browser runs (`link::HOST_CONNECTORS`); this computer's for none.
 */
export function connectorsOn(host: string | undefined) {
  const on = (method: string, params: object) => call(method, host ? { ...params, host } : params);
  return connectorsMethods(on);
}

/** The host's backend methods for connectors (`crates/connectors`). */
export const connectorsApi = connectorsOn(undefined);

export type Tone = 'ok' | 'warn' | 'error' | undefined;

/** A connector's state in a few words, and the tone of its dot. */
export function connectorStatus(connector: Connector): { text: string; tone: Tone } {
  switch (connector.state) {
    case 'connected': {
      const count = connector.tools.length;
      return {
        text: count ? `Connected · ${count} ${count === 1 ? 'tool' : 'tools'}` : 'Connected',
        tone: 'ok',
      };
    }
    case 'signed_out':
      return { text: 'Not signed in', tone: 'warn' };
    case 'signing_in':
      return {
        text: connector.pending ? 'Opening your browser…' : 'Waiting for the browser sign-in',
        tone: 'warn',
      };
    case 'connecting':
      return { text: connector.pending ? 'Adding…' : 'Connecting…', tone: undefined };
    case 'failed':
      return { text: firstLine(connector.error) || 'Couldn’t connect', tone: 'error' };
    case 'off':
      return { text: 'Off', tone: undefined };
  }
}

function firstLine(text: string | null | undefined): string {
  return (text ?? '').split('\n')[0].trim();
}

/** Tools that read and tools that change, each in the server's order. */
export function splitTools(tools: readonly ConnectorTool[]): {
  reads: ConnectorTool[];
  changes: ConnectorTool[];
} {
  return {
    reads: tools.filter((tool) => tool.readOnly),
    changes: tools.filter((tool) => !tool.readOnly),
  };
}

/** The presets not yet added, in the host's order. */
export function presetsToAdd(status: ConnectorsStatus): ConnectorPreset[] {
  const added = new Set(status.connectors.map((connector) => connector.preset).filter(Boolean));
  return status.presets.filter((preset) => !added.has(preset.id));
}

/**
 * A row for a connector being added, shown on the click that adds it, until
 * the host answers with the real one.
 */
export function pendingConnector(preset: ConnectorPreset | null, name: string): Connector {
  const auth = preset?.auth ?? 'oauth';
  return {
    id: `pending:${preset?.id ?? name}`,
    name: preset?.name ?? name,
    preset: preset?.id ?? null,
    url: preset?.url ?? '',
    auth,
    enabled: true,
    state: auth === 'oauth' ? 'signing_in' : 'connecting',
    tools: [],
    hasClientId: false,
    pending: true,
  };
}

/** The connector `after` has that `before` did not: the one just added. */
export function added(
  before: ConnectorsStatus | null,
  after: ConnectorsStatus,
): Connector | undefined {
  const known = new Set(before?.connectors.map((connector) => connector.id));
  return after.connectors.find((connector) => !known.has(connector.id));
}

/** A failed call's message, without the `Error: ` a thrown error starts with. */
export function problem(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '');
}

/** Whether the host is still working on any connector, so Settings checks again soon. */
export function settling(status: ConnectorsStatus | null): boolean {
  return Boolean(
    status?.connectors.some(
      (connector) => connector.state === 'connecting' || connector.state === 'signing_in',
    ),
  );
}

/**
 * The last list the host sent, kept across openings of Settings so the page
 * shows at once and refreshes behind it.
 */
let lastKnown: ConnectorsStatus | null = null;
export const connectorsCache = {
  get: () => lastKnown,
  set: (status: ConnectorsStatus) => {
    lastKnown = status;
  },
};

/** The last list each linked host sent, as `connectorsCache` keeps this computer's. */
const hostsKnown = new Map<string, ConnectorsStatus>();

/** `connectorsCache`, for the linked host `host` names; this computer's for none. */
export function connectorsCacheOn(host: string | undefined) {
  if (!host) return connectorsCache;
  return {
    get: () => hostsKnown.get(host) ?? null,
    set: (status: ConnectorsStatus) => void hostsKnown.set(host, status),
  };
}
