import { listen } from '@tauri-apps/api/event';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { backend } from '../../api';
import { reportUnscoped } from '../../report';

/**
 * Cloud machines (`crates/machines`): computers River Pilot starts for the user at a provider
 * they connected with their own account, to run threads on. A machine is a linked host like any
 * other; what is kept here is what a link can't say: that it sleeps, is being set up, or failed.
 */

/** A place machines can be started. */
export interface MachineProvider {
  id: string;
  name: string;
  blurb: string;
  /** What one costs and where it runs. */
  cost: string;
  keyUrl: string;
  keyHelp: string;
  /** Whether it can stop one machine at a monthly amount. */
  limits: boolean;
  /** Why none can be started there yet. */
  unavailable?: string | null;
  /** The user's organization or workspace there, once connected. */
  account?: string | null;
}

export type MachineSizeId = 'small' | 'medium' | 'large';

export interface MachineSize {
  id: MachineSizeId;
  cpus: number;
  memoryGb: number;
}

export type MachineState =
  'starting' | 'awake' | 'asleep' | 'waking' | 'sleeping' | 'deleting' | 'failed' | 'unknown';

export interface Machine {
  /** Its linked host's name too. */
  name: string;
  provider: string;
  /** Its host id, once River Pilot runs there. */
  host?: string | null;
  size: MachineSize;
  /** Dollars a month after which the provider stops it. */
  limit?: number | null;
  state: MachineState;
  /** What is being done while it starts. */
  step?: string | null;
  problem?: string | null;
  /** Open threads there, and how many of them work. */
  threads: number;
  working: number;
  /** Shown before the host has answered: it has no name yet. */
  pending?: boolean;
}

export interface MachineAccount {
  id: string;
  name: string;
}

export interface MachinesStatus {
  providers: MachineProvider[];
  /** The provider new machines start at when none is named. */
  default?: string | null;
  sizes: MachineSize[];
  machines: Machine[];
  /** Set on an answer to `connect`: the key reaches several accounts, and one must be picked. */
  choose?: MachineAccount[];
  /** Set on an answer to `start`: the new machine's name. */
  started?: string;
}

/** A change shown before the host has made it. */
type Overlay = (status: MachinesStatus) => MachinesStatus;

let said: MachinesStatus | null = null;
let overlays: readonly Overlay[] = [];
let shown: MachinesStatus | null = null;
let asked = 0;
let watching = false;
const listeners = new Set<() => void>();

function show() {
  shown = said && overlays.reduce((status, overlay) => overlay(status), said);
  listeners.forEach((listener) => listener());
}

function accept(answer: unknown) {
  const status = answer as Partial<MachinesStatus> | null;
  // A host without cloud machines answers with none of this.
  if (!Array.isArray(status?.providers) || !Array.isArray(status.machines)) return;
  said = {
    providers: status.providers,
    default: status.default,
    sizes: status.sizes ?? [],
    machines: status.machines,
  };
  show();
}

/** Asks the host how the machines are. An older host has none, and nothing of them shows. */
export async function refreshMachines(): Promise<void> {
  const mine = ++asked;
  try {
    const answer = await backend<unknown>('machines', {});
    if (mine === asked) accept(answer);
  } catch (error) {
    console.debug('cloud machines: reading failed', error);
  }
}

function subscribe(listener: () => void) {
  if (!watching) {
    watching = true;
    void listen('river-pilot-machines', () => void refreshMachines()).catch((error: unknown) =>
      console.debug('cloud machines: no change events', error),
    );
    void refreshMachines();
  }
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Reads something of the machines; `null` while unknown, or on a host that has none. */
export function useMachines<T>(select: (status: MachinesStatus | null) => T): T {
  const read = () => select(shown);
  return useSyncExternalStore(subscribe, read, read);
}

/** Sends `method`, with `overlay` in the picture until it is answered. */
async function change(
  method: string,
  params: object,
  overlay?: Overlay,
): Promise<Partial<MachinesStatus>> {
  if (overlay) {
    overlays = [...overlays, overlay];
    show();
  }
  let answer: Partial<MachinesStatus> | null;
  try {
    answer = await backend<Partial<MachinesStatus> | null>(method, params);
    // A reading asked for before this answer is older than it.
    asked++;
  } finally {
    if (overlay) overlays = overlays.filter((each) => each !== overlay);
    show();
  }
  accept(answer);
  return answer ?? {};
}

const editMachine =
  (name: string, fields: Partial<Machine>): Overlay =>
  (status) => ({
    ...status,
    machines: status.machines.map((machine) =>
      machine.name === name ? { ...machine, ...fields } : machine,
    ),
  });

/**
 * Connects a provider with the user's key. Resolves the accounts to choose from when the key
 * reaches several; the same key then comes again with one of them.
 */
export const connectProvider = (provider: string, key: string, account?: string) =>
  change('machine_connect', { provider, key, ...(account ? { account } : {}) }).then(
    (answer) => answer.choose ?? [],
  );

export const disconnectProvider = (provider: string) =>
  change('machine_disconnect', { provider }, (status) => ({
    ...status,
    default: status.default === provider ? null : status.default,
    providers: status.providers.map((each) =>
      each.id === provider ? { ...each, account: null } : each,
    ),
  }));

/** Picks where new machines start; `null` asks each time. */
export const setDefaultProvider = (provider: string | null) =>
  change('machine_default', { provider }, (status) => ({ ...status, default: provider }));

/** Starts a machine, which shows at once, and resolves its name; the setup goes on behind. */
export function startMachine(provider: string, size: MachineSize, limit?: number) {
  const before = new Set(said?.machines.map((machine) => machine.name));
  return change(
    'machine_start',
    { provider, size: size.id, ...(limit ? { limit } : {}) },
    (status) =>
      // Its real row can arrive as an event before the answer does.
      status.machines.some((machine) => !before.has(machine.name))
        ? status
        : {
            ...status,
            machines: [
              ...status.machines,
              {
                name: 'New machine',
                provider,
                size,
                limit,
                state: 'starting',
                step: 'Asking for a machine',
                threads: 0,
                working: 0,
                pending: true,
              },
            ],
          },
  ).then((answer) => answer.started ?? '');
}

export const wakeMachine = (name: string) =>
  change('machine_wake', { name }, editMachine(name, { state: 'waking' }));
export const sleepMachine = (name: string) =>
  change('machine_sleep', { name }, editMachine(name, { state: 'sleeping' }));
export const deleteMachine = (name: string) =>
  change('machine_delete', { name }, editMachine(name, { state: 'deleting' }));

/** The providers the user connected. */
export const connectedProviders = (status: MachinesStatus | null) =>
  status?.providers.filter((provider) => provider.account && !provider.unavailable) ?? [];

/** The machine behind a linked host, if it is one. */
export const machineOf = (status: MachinesStatus | null, host: string | undefined) =>
  host ? status?.machines.find((machine) => machine.host === host) : undefined;

/**
 * Whether a host is a machine at rest or on its way back: its link is down, and nothing is
 * wrong, since whatever is sent there wakes it.
 */
export const resting = (machine: Machine | undefined) =>
  machine?.state === 'asleep' || machine?.state === 'waking' || machine?.state === 'sleeping';

/**
 * Wakes the machine `host` names, if it sleeps, once for each `key` opened: what is on it can
 * only be read while it is awake. One that goes back to sleep while the same thing stays open is
 * left alone.
 */
export function useWake(host: string | undefined, key = host) {
  const name = useMachines((status) => machineOf(status, host)?.name);
  const state = useMachines((status) => machineOf(status, host)?.state);
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!name || !state || state === 'unknown' || seen.current === key) return;
    seen.current = key;
    if (state === 'asleep') void wakeMachine(name).catch(reportUnscoped);
  }, [name, state, key]);
}

/** `2 CPUs, 4 GB`. */
export const sizeWords = (size: MachineSize) => `${size.cpus} CPUs, ${size.memoryGb} GB`;

/** For tests: what the host said, without asking it. */
export function setMachinesForTest(status: MachinesStatus | null) {
  watching = status !== null;
  said = status;
  overlays = [];
  show();
}
