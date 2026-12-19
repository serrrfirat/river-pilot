import { listen } from '@tauri-apps/api/event';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { workflow } from '../../api';
import type { HumanNeed } from '../../NeedsYou';
import type { Answer } from '../../types';
import { send } from './actions';

/**
 * A call that shaped a project, with its reason: one an agent made under the
 * user's orders (`record_decision`), or one the user made on a Needs-you
 * card. The host keeps them (`crates/core/src/decisions.rs`); this module
 * reads them per project, keeps what it read across visits, and adds the
 * user's own decisions the moment they make them.
 */
export interface Decision {
  /** An agent's decision id, or `need:<card id>` for the user's answer on a card. */
  id: string;
  at: string;
  threadId: string;
  threadTitle: string;
  by: 'agent' | 'you';
  /** `needs` when the user decided on a Needs-you card. */
  where?: 'needs';
  /** The card, for a decision made in Needs you. */
  need?: string;
  title: string;
  why: string;
  /** The order or rule it ran under. */
  under?: string;
  /** What it rests on: PR URLs, commit SHAs, paths or links. */
  refs: string[];
  /** What undoing it would do, when its thread can undo it. */
  undo?: string;
  /** The decision this one undid. */
  undoes?: string;
  /** Other threads it is about: a project's, when its Chief of Staff decided for it. */
  about?: string[];
  undoneAt?: string;
  /** What the user chose on the card: its option, or Done. */
  result?: string;
  /** Not yet on the host: the user's answer, shown while it lands. */
  pending?: boolean;
}

interface Read {
  decisions: Decision[];
}

/** What each project's list last read, by its threads, so a visit shows it at once. */
const lists = new Map<string, Decision[]>();
/** The user's decisions made in this window, until the host lists them. */
let decided: Decision[] = [];
/** Agent decisions the user asked their thread to undo, until the undo lands. */
let undoing = new Map<string, string>();
let version = 0;
const listeners = new Set<() => void>();

function changed() {
  version += 1;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) follow();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) unfollow();
  };
}

/** Thread ids whose decisions are wanted, by the key of their list. */
const wanted = new Map<string, Set<string>>();
let stopListening: (() => void) | undefined;
let refreshing: ReturnType<typeof setTimeout> | undefined;

/** A thread changed on the host: its lists read again, a moment later, once. */
function follow() {
  let stopped = false;
  void listen<string>('river-pilot-changed', ({ payload }) => {
    const keys = [...wanted].filter(([, ids]) => ids.has(payload)).map(([key]) => key);
    if (keys.length) later(keys);
  })
    .then((stop) => {
      if (stopped) stop();
      else stopListening = stop;
    })
    .catch((error: unknown) => console.debug('Following decisions', error));
  stopListening = () => {
    stopped = true;
  };
}

function unfollow() {
  stopListening?.();
  stopListening = undefined;
}

const queued = new Set<string>();
function later(keys: string[]) {
  keys.forEach((key) => queued.add(key));
  clearTimeout(refreshing);
  refreshing = setTimeout(() => {
    const keys = [...queued];
    queued.clear();
    for (const key of keys) {
      const ids = wanted.get(key);
      if (ids) void read(key, [...ids]);
    }
  }, 250);
}

const keyOf = (threadIds: readonly string[]) => [...threadIds].sort().join(',');

/** Reads a project's decisions; a failure keeps what it had and goes to the debug log. */
async function read(key: string, threadIds: string[]): Promise<void> {
  if (!threadIds.length) {
    lists.set(key, []);
    changed();
    return;
  }
  try {
    const answer = await workflow<Read>('', 'decisions', { threads: threadIds, limit: 200 });
    const list = answer?.decisions ?? [];
    lists.set(key, list);
    const listed = new Set(list.map((decision) => decision.id));
    decided = decided.filter((decision) => !listed.has(decision.id));
    for (const decision of list)
      if (decision.undoneAt && undoing.has(decision.id)) {
        undoing = new Map(undoing);
        undoing.delete(decision.id);
      }
    changed();
  } catch (error) {
    console.debug('Reading decisions', error);
    if (!lists.has(key)) {
      lists.set(key, []);
      changed();
    }
  }
}

/**
 * A project's decisions, newest first: what the host listed for its
 * threads, with the user's own just made in Needs you at the top. Until the
 * first read lands it is `undefined`; after that, a visit shows the last
 * list at once and reads it again behind it.
 */
export function useDecisions(threadIds: readonly string[]): Decision[] | undefined {
  const key = keyOf(threadIds);
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    const ids = key ? key.split(',') : [];
    wanted.set(key, new Set(ids));
    void read(key, ids);
    return () => void wanted.delete(key);
  }, [key]);
  const listed = lists.get(key);
  const mine = useSyncExternalStore(subscribe, () => decided);
  return useMemo(() => {
    if (!listed) return undefined;
    const ids = new Set(key.split(','));
    const fresh = mine.filter((decision) => ids.has(decision.threadId));
    return fresh.length ? [...fresh, ...listed] : listed;
  }, [listed, mine, key]);
}

/** The thread an agent decision was asked to undo, while the undo is on its way. */
export function useUndoing(id: string): boolean {
  useSyncExternalStore(subscribe, () => version);
  return undoing.has(id);
}

/** The decisions named, read from the host, for a decision card in an answer. */
export async function decisionsById(ids: string[]): Promise<Decision[]> {
  const answer = await workflow<Read>('', 'decisions', { ids, limit: ids.length || 1 });
  return answer?.decisions ?? [];
}

/** The words a Needs-you answer chose: its options, else that it was answered. */
function resultOf(values: Record<string, Answer>): string | undefined {
  const answers = Object.values(values);
  if (answers.every((answer) => answer.skipped)) return undefined;
  const chosen = answers.flatMap((answer) => answer.selected).filter(Boolean);
  if (chosen.length) return chosen.join(', ');
  return answers.some((answer) => answer.text.trim()) ? 'Answered' : undefined;
}

/**
 * The user just decided `need` in Needs you: its project's Decisions shows it
 * at once, as the host will once it has the answer. `undone` takes it back
 * when the answer did not land.
 */
export function justDecided(
  need: Pick<HumanNeed, 'id' | 'threadId' | 'title' | 'threadTitle'>,
  values: Record<string, Answer> | 'done',
): () => void {
  const result = values === 'done' ? 'Done' : resultOf(values);
  if (!result) return () => {};
  const text =
    values === 'done'
      ? ''
      : Object.values(values)
          .map((answer) => answer.text.trim())
          .filter(Boolean)
          .join(' ');
  const decision: Decision = {
    id: `need:${need.id}`,
    need: need.id,
    at: new Date().toISOString(),
    threadId: need.threadId,
    threadTitle: need.threadTitle,
    by: 'you',
    where: 'needs',
    title: need.title,
    why: text,
    refs: [],
    result,
    pending: true,
  };
  decided = [decision, ...decided.filter((each) => each.id !== decision.id)];
  changed();
  return () => {
    decided = decided.filter((each) => each !== decision);
    changed();
  };
}

/**
 * Asks the thread that made `decision` to undo it, the way the user would in
 * its conversation; the row says so until the thread records the undo.
 */
export async function askToUndo(decision: Decision): Promise<void> {
  if (!decision.undo || undoing.has(decision.id)) return;
  undoing = new Map(undoing).set(decision.id, decision.threadId);
  changed();
  try {
    await send(
      { id: decision.threadId },
      `Please undo your decision “${decision.title}”: ${decision.undo} Once it is undone, record that with record_decision, undoes ${decision.id}.`,
    );
  } catch (error) {
    undoing = new Map(undoing);
    undoing.delete(decision.id);
    changed();
    throw error;
  }
}

/** For tests: forget every list and decision made here. */
export function resetDecisions() {
  lists.clear();
  decided = [];
  undoing = new Map();
  wanted.clear();
  changed();
}
