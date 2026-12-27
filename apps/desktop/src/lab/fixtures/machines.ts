import { emit } from '@tauri-apps/api/event';
import type { Machine, MachineProvider, MachinesStatus } from '../../next/data/machines';

/**
 * Cloud machines in the lab: a host that keeps its providers and machines in memory and answers
 * as `crates/machines` does, a new machine taking a few seconds a step. A key that starts with
 * "team" reaches two accounts; one shorter than twelve characters is refused.
 */
const providers: MachineProvider[] = [
  {
    id: 'fly',
    name: 'Fly Sprites',
    blurb: 'Machines that sleep when nothing runs and keep their files.',
    cost: 'About $0.06 an hour while a thread works. Runs in Virginia, US.',
    keyUrl: 'https://sprites.dev/account',
    keyHelp: 'Make a token for your organization at sprites.dev.',
    limits: true,
  },
  {
    id: 'render',
    name: 'Render',
    blurb: 'Render Sandboxes, in public beta. They sleep when nothing runs.',
    cost: 'About $0.15 an hour while a thread works. Runs in Oregon, US.',
    keyUrl: 'https://dashboard.render.com/settings#api-keys',
    keyHelp: 'Make an API key in your Render account settings.',
    limits: false,
  },
  {
    id: 'terminum',
    name: 'Terminum',
    blurb: 'Virtual machines on Terminum Cloud.',
    cost: '',
    keyUrl: '',
    keyHelp: '',
    limits: false,
    unavailable: 'Terminum has no way for an app to start a machine yet.',
  },
];

const sizes = (['small', 'medium', 'large'] as const).map((id, step) => ({
  id,
  cpus: 2 << step,
  memoryGb: 4 << step,
}));

const STEPS = [
  'Asking for a machine',
  'Preparing the machine',
  'Sending River Pilot',
  'Starting River Pilot',
  'Linking it',
];

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));

export function machinesBackend(kind: 'none' | 'connected' | 'running') {
  const fly = (patch: Partial<Machine>): Machine => ({
    name: 'fly-1',
    provider: 'fly',
    host: 'box-host',
    size: sizes[0],
    state: 'asleep',
    threads: 1,
    working: 0,
    ...patch,
  });
  let status: MachinesStatus = {
    default: null,
    sizes,
    providers: providers.map((provider) => ({
      ...provider,
      account:
        kind !== 'none' && provider.id === 'fly'
          ? 'tidewatch'
          : kind === 'running' && provider.id === 'render'
            ? 'Sam’s workspace'
            : null,
    })),
    machines:
      kind === 'running'
        ? [
            fly({}),
            fly({
              name: 'fly-2',
              host: 'fly-2-host',
              size: sizes[1],
              limit: 20,
              state: 'awake',
              threads: 3,
              working: 2,
            }),
            fly({
              name: 'render-1',
              provider: 'render',
              host: null,
              state: 'failed',
              threads: 0,
              problem: 'Render needs a card on file before it starts a sandbox.',
            }),
          ]
        : [],
  };
  const set = (next: Partial<MachinesStatus>) => {
    status = { ...status, ...next };
    void emit('river-pilot-machines');
    return status;
  };
  const edit = (name: string, patch: Partial<Machine>) =>
    set({
      machines: status.machines.map((machine) =>
        machine.name === name ? { ...machine, ...patch } : machine,
      ),
    });
  const provide = (id: string, account: string | null) =>
    set({
      providers: status.providers.map((provider) =>
        provider.id === id ? { ...provider, account } : provider,
      ),
    });
  return {
    machines: () => status,
    machine_connect: async (asked: { provider: string; key: string; account?: string }) => {
      await later(900);
      const { name } = status.providers.find((provider) => provider.id === asked.provider)!;
      if (asked.key.length < 12) throw new Error(`${name} did not accept the key.`);
      if (asked.key.startsWith('team') && !asked.account)
        return {
          ...status,
          choose: [
            { id: 'tidewatch', name: 'tidewatch' },
            { id: 'personal', name: 'sam' },
          ],
        };
      return provide(asked.provider, asked.account ?? 'tidewatch');
    },
    machine_disconnect: ({ provider }: { provider: string }) => provide(provider, null),
    machine_default: ({ provider }: { provider: string | null }) => set({ default: provider }),
    machine_start: (asked: { provider: string; size: Machine['size']['id']; limit?: number }) => {
      const number = status.machines.filter((each) => each.provider === asked.provider).length + 1;
      const name = `${asked.provider}-${number}`;
      const machine = fly({
        name,
        provider: asked.provider,
        host: null,
        size: sizes.find((size) => size.id === asked.size)!,
        limit: asked.limit,
        state: 'starting',
        step: STEPS[0],
        threads: 0,
      });
      set({ machines: [...status.machines, machine] });
      void (async () => {
        for (const step of STEPS.slice(1)) {
          await later(1500);
          edit(name, { step });
        }
        await later(1500);
        edit(name, { state: 'awake', step: null, host: `${name}-host` });
      })();
      return { ...status, started: name };
    },
    machine_wake: async ({ name }: { name: string }) => {
      edit(name, { state: 'waking' });
      await later(3000);
      return edit(name, { state: 'awake' });
    },
    machine_sleep: async ({ name }: { name: string }) => {
      await later(1200);
      return edit(name, { state: 'asleep' });
    },
    machine_delete: async ({ name }: { name: string }) => {
      await later(1500);
      return set({ machines: status.machines.filter((machine) => machine.name !== name) });
    },
  };
}
