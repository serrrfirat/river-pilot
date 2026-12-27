import { useContext } from 'react';
import { act, workflow } from '../../api';
import { composerDraft, updateComposerDraft } from '../../composerDrafts';
import { ownerSupports } from '../../HostChip';
import { DaemonCapabilities } from '../../hooks';
import { isLocal, useHostDirectory, type HostLink, type HostsState } from '../../hosts';
import { isMac } from '../../keys';
import { report } from '../../report';
import type { Thread } from '../../types';
import { createThread, send, type NewThread } from './actions';
import { machineOf, resting, useMachines, type MachinesStatus } from './machines';
import { appStore, showProvisional, useApp } from './store';

/**
 * "The cloud" is a computer the user picked in Settings from the ones this one links to. A thread
 * continues there, or comes back, under the same name with its unfinished work, its schedules and
 * the threads working for it, while the one it came from closes (`crates/core/src/carry.rs`).
 */

/** What both computers must run to carry a thread with everything it is. */
const CARRY = 'thread_move';

/** A computer a thread can continue on. */
export interface Destination {
  /** Its host id. */
  id: string;
  name: string;
  /** Why it can't take a thread now, if it can't. */
  blocked?: string;
  /** What is being done on a cloud machine still being set up: it takes the thread once ready. */
  starting?: string;
}

/** What this computer is called where a thread comes back to it. */
export const thisComputer = () => (isMac() ? 'this Mac' : 'this computer');

/** The computers that can be the cloud: each this one links to itself, unless it is shared. */
export const cloudLinks = (hosts: HostsState): HostLink[] =>
  hosts.hosts.filter(
    (link) =>
      !!link.id &&
      link.id !== hosts.self.id &&
      !link.inbound &&
      !link.shared &&
      !link.daemon?.shared,
  );

/**
 * The chosen cloud, or `undefined` while none is. The first cloud machine becomes it by itself,
 * so one on its way counts already. `made` names the one the user just started.
 */
export function cloudOf(
  chosen: string | undefined,
  hosts: HostsState,
  own: readonly string[],
  machines: MachinesStatus | null = null,
  made?: string,
): Destination | undefined {
  if (!chosen) {
    const next = machines?.machines.find((machine) =>
      made ? machine.name === made : machine.state === 'starting',
    );
    if (next?.state === 'starting') {
      const step = next.step ?? 'Almost ready';
      const starting = step.charAt(0).toLowerCase() + step.slice(1);
      const name = next.pending ? 'your new machine' : next.name;
      return { id: '', name, blocked: `Setting it up: ${starting}`, starting };
    }
    // Ready, and the setting is about to say so.
    if (made && next?.host && !next.problem) return cloudOf(next.host, hosts, own, machines);
    return undefined;
  }
  const machine = machineOf(machines, chosen);
  if (machine?.problem) return { id: chosen, name: machine.name, blocked: 'It can’t be used now' };
  // A sleeping machine takes a thread all the same: sending it there wakes it.
  if (machine && resting(machine)) return { id: chosen, name: machine.name };
  const link = cloudLinks(hosts).find((each) => each.id === chosen);
  if (!link)
    return machine
      ? { id: chosen, name: machine.name, blocked: `Connecting to ${machine.name}` }
      : { id: chosen, name: 'Your cloud', blocked: 'It isn’t linked any more' };
  const blocked =
    link.state !== 'connected'
      ? `${link.name} isn’t answering`
      : !own.includes(CARRY)
        ? 'Update River Pilot on this computer first'
        : !ownerSupports(link.id, CARRY, own, hosts)
          ? `Update River Pilot on ${link.name} first`
          : undefined;
  return { id: chosen, name: link.name, blocked };
}

const same = (a: Destination | undefined, b: Destination | undefined) =>
  a?.id === b?.id &&
  a?.name === b?.name &&
  a?.blocked === b?.blocked &&
  a?.starting === b?.starting;

let last: Destination | undefined;
/** The same object while nothing about the cloud changed, so a ping sample redraws nothing. */
const steady = (next: Destination | undefined) => (same(last, next) ? last : (last = next));

export function useCloud(made?: string): Destination | undefined {
  const own = useContext(DaemonCapabilities);
  const chosen = useApp((state) => state.config.cloud?.host);
  const machines = useMachines((status) => status);
  return useHostDirectory((hosts) => steady(cloudOf(chosen, hosts, own, machines, made)));
}

/** Whether this computer can carry threads at all, so Settings offers a cloud. */
export const useCarries = () => useContext(DaemonCapabilities).includes(CARRY);

/** Why `thread`, on another computer, can't come back to this one now, if it can't. */
export function useBackBlocked(thread: Pick<Thread, 'host'>): string | undefined {
  const own = useContext(DaemonCapabilities);
  const rests = useMachines((status) => resting(machineOf(status, thread.host)));
  return useHostDirectory((hosts) => {
    if (isLocal(thread, hosts) || rests) return undefined;
    const link = hosts.hosts.find((each) => each.id === thread.host);
    if (link?.state !== 'connected') return `${link?.name ?? 'Its computer'} isn’t answering`;
    if (!own.includes(CARRY)) return 'Update River Pilot on this computer first';
    if (!ownerSupports(thread.host, CARRY, own, hosts))
      return `Update River Pilot on ${link.name} first`;
    return undefined;
  });
}

/** What goes along with a thread and what stays, read from its folder. */
export interface CarryPreview {
  /** Why it can't go, in words for the user; nothing else is set then. */
  refused?: string;
  /** Its repository, as a URL. */
  repository?: string;
  /** Files changed and not committed. */
  changed?: number;
  /** Commits origin doesn't have. */
  unpushed?: number;
  /** Files that stay because they are named like keys, the first few. */
  left?: string[];
  leftCount?: number;
  /** Open threads working for it, which move with it. */
  workers?: number;
}

/** What became of the threads working for one that moved. */
export interface Carried {
  along: { id: string; title: string; was: string }[];
  /** Those that could not go; they keep working for it from where they are. */
  stayed: { id: string; title: string; why: string }[];
}

export const previewCarry = (thread: Pick<Thread, 'id'>) =>
  workflow<CarryPreview>(thread.id, 'carry_preview');

/** Moves words waiting in the message box of `from`, which closed, to `to`, where it goes on. */
export function bringDraft(from: Pick<Thread, 'id' | 'draft'>, to: Pick<Thread, 'id' | 'draft'>) {
  const { text } = composerDraft(from);
  if (!text.trim() || composerDraft(to).text) return;
  updateComposerDraft(to.id, (current) => ({ ...current, text }));
  updateComposerDraft(from.id, (current) => ({ ...current, text: '' }));
}

/**
 * Carries `thread`, and the threads working for it, to the computer `host` and closes them where
 * they were. A turn under way picks up there by itself. Resolves the thread that goes on.
 */
export async function carryThread(
  thread: Thread,
  host: string,
): Promise<{ created: Thread; carried?: Carried }> {
  const { carried, ...created } = await act<Thread & { carried?: Carried }>({
    action: 'fork_to_host',
    id: thread.id,
    host,
    carry: true,
  });
  showProvisional({ ...created, provisional: undefined });
  bringDraft(thread, created);
  return { created, carried };
}

/**
 * Starts a thread on the cloud from a folder here: made here, carried with the folder's work, and
 * the one it was made as goes. Resolves the thread there; a refusal leaves nothing behind.
 */
export async function startInCloud(
  spec: NewThread,
  text: string,
  host: string,
  contextWindow: number | null,
): Promise<string> {
  const { id, created } = createThread(spec);
  const thread = await created;
  const drop = () =>
    act({ action: 'delete_thread', id }).catch((error: unknown) => report(error, id));
  let there: Thread;
  try {
    if (contextWindow !== null)
      await act({
        action: 'set_model',
        id,
        model: thread.model,
        effort: thread.effort,
        contextWindow,
      });
    there = (await carryThread(thread, host)).created;
  } catch (error) {
    void drop();
    throw error;
  }
  void drop();
  if (text) void send(there, text).catch((error: unknown) => report(error, there.id));
  return there.id;
}

/** The thread that goes on from a closed one that was carried to another computer. */
export const useMovedTo = (id: string) =>
  useApp((state) =>
    state.threads.find((each) => each.forkedFrom?.moved && each.forkedFrom.threadId === id),
  );

/** Whether the thread `id` is still listed, to open it. */
export const listed = (id: string) => appStore.get().threads.some((each) => each.id === id);
