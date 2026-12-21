import { act, workflow, type Command } from '../../api';
import { clearSent, composerDraft, sendRev, updateComposerDraft } from '../../composerDrafts';
import { NotCreated, confirm, hold, refuse } from '../../provisional';
import { submit, type Delivery } from '../../outbox';
import { report, reportUnscoped } from '../../report';
import { localActions } from '../../hooks';
import { promptOf, uploadsSettled } from '../conversation/attach';
import type { Answer, Attachment, NeedsHuman, Skill, Thread } from '../../types';
import { go } from './route';
import { appStore, dropProvisional, showProvisional, transcripts } from './store';

/**
 * What the new app asks the host to do. Each shows its effect at once where
 * the host's answer would only confirm it, and sends errors to the thread's
 * agent, or to the debug log when no thread is behind them (`report.ts`).
 */

/** Sends a message to a thread. Shown at once; the outbox delivers it, across restarts. */
export async function send(
  thread: Pick<Thread, 'id'>,
  text: string,
  {
    delivery = 'steer',
    skills = [],
    attachments = [],
  }: { delivery?: Delivery; skills?: Skill[]; attachments?: Attachment[] } = {},
): Promise<void> {
  const prompt = text.trim();
  if (!prompt && !attachments.length) return;
  await submit(
    { id: crypto.randomUUID(), threadId: thread.id, prompt, skills, attachments, delivery },
    sendRev(),
  );
}

/**
 * Sends what a thread's message box holds and empties the box once the
 * message is safe in the outbox, unless it was edited meanwhile. A thread
 * its host never made keeps the words in the box. Resolves whether it went.
 */
export async function sendDraft(
  thread: Pick<Thread, 'id' | 'draft'>,
  { delivery = 'steer', skills = [] }: { delivery?: Delivery; skills?: Skill[] } = {},
): Promise<boolean> {
  composerDraft(thread);
  // Files still on their way up land first; one that fails was reported and stays out.
  await uploadsSettled(thread.id);
  const current = composerDraft(thread);
  const prompt = promptOf(current.text, current.attachments);
  if (!prompt && !current.attachments.length) return false;
  const clearedRev = sendRev();
  try {
    await submit(
      {
        id: crypto.randomUUID(),
        threadId: thread.id,
        prompt,
        skills,
        attachments: current.attachments,
        delivery,
      },
      clearedRev,
    );
  } catch (error) {
    if (error instanceof NotCreated) return false;
    throw error;
  }
  clearSent(thread.id, current, clearedRev);
  return true;
}

/**
 * Opens the Chief of Staff's conversation with `words` in its message box
 * and the caret after them, for the user to finish and send.
 */
export function askChief(chief: Pick<Thread, 'id' | 'draft'>, words: string) {
  composerDraft(chief);
  updateComposerDraft(chief.id, (current) => ({ ...current, text: words }));
  go({ page: 'chief', tab: 'conversation' });
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>('.rp .composer textarea');
    if (!box) return;
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  });
}

export const stop = (id: string) =>
  act({ action: 'stop', id }).catch((error: unknown) => report(error, id));

/** A move to Closed, which Undo takes back for five minutes (`placement_undo.rs`). */
export interface Closing {
  id: string;
  token: string;
  from: Thread['placement'];
}

/**
 * A reversible placement goes as a command: the host refuses one that names neither a command
 * nor the time it was made, and runs a command once however often a lost answer resends it.
 */
const gesture = (): Command => ({ id: crypto.randomUUID(), at: Date.now() });

/** Closes a thread and the threads it started, keeping what's needed for Undo. */
export async function closeThread(thread: Thread): Promise<Closing> {
  const token = crypto.randomUUID();
  const from = thread.placement;
  await act(
    { action: 'place_with_undo', id: thread.id, from, placement: 'retired', token },
    gesture(),
  );
  return { id: thread.id, token, from };
}

export const undoClose = ({ id, token }: Closing) =>
  act({ action: 'undo_placement', id, token }, gesture()).catch((error: unknown) =>
    report(error, id),
  );

/** Puts a closed thread back under its project. */
export const reopen = (id: string) =>
  act({ action: 'set_placement', id, placement: 'active' }).catch((error: unknown) =>
    report(error, id),
  );

export const markRead = (id: string) =>
  act({ action: 'set_unread', id, unread: false }).catch(reportUnscoped);

/** Where a new thread starts, and what it is called. */
export interface NewThread {
  title?: string;
  /** The warp it joins. */
  warp?: string | null;
  /** The folder it works in; the project's when absent. */
  cwd?: string;
  /** A thread already in the project, whose folder and repository it shares. */
  projectOf?: string;
  /** Its model and effort; the defaults for new threads when absent. */
  model?: string;
  effort?: string;
}

/**
 * Makes a thread and shows it at once. Its host hears of it through
 * `create`; anything that names it waits until the host confirms it
 * (`provisional.ts`), so a message sent at once goes once it exists.
 */
export function createThread(spec: NewThread = {}): { id: string; created: Promise<Thread> } {
  const { config } = appStore.get();
  const id = crypto.randomUUID();
  const title = spec.title?.trim() ?? '';
  const model = spec.model || config.defaultModel;
  const effort = spec.effort || config.defaultEffort;
  const provisional: Thread = {
    id,
    title,
    untitled: !title,
    cwd: spec.cwd ?? config.defaultWorkspace ?? '',
    model,
    effort,
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    unread: false,
    queuePaused: false,
    setup: { state: 'preparing', detail: 'Creating the thread' },
    warp: spec.warp ?? null,
    position: Number.MAX_SAFE_INTEGER,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    provisional: {},
  };
  hold(id);
  transcripts.created(id);
  showProvisional(provisional);
  const created = workflow<Thread>(id, 'create', {
    // The host refuses a thread without a name: one not named yet goes as "New thread",
    // untitled, as classic's does, so it is named from its first message.
    title: title || 'New thread',
    untitled: !title,
    warp: spec.warp ?? undefined,
    projectOf: spec.projectOf,
    cwd: spec.projectOf ? undefined : spec.cwd || config.defaultWorkspace || undefined,
    model,
    effort,
  }).then(
    (thread) => {
      confirm(id);
      transcripts.confirmed(id);
      return thread;
    },
    (error: unknown) => {
      refuse(id, error);
      dropProvisional(id);
      reportUnscoped(error);
      throw error;
    },
  );
  return { id, created };
}

/** Makes a thread and sends it its first message. */
export function startThread(spec: NewThread, text: string): string {
  const { id, created } = createThread(spec);
  created.catch(() => {});
  void send({ id }, text).catch((error: unknown) => report(error, id));
  return id;
}

/** Starts a copy of a thread with its history up to `item`, idle, and opens it. */
export async function forkThread(thread: Pick<Thread, 'id'>, item?: string): Promise<Thread> {
  const created = await act<Thread>({ action: 'fork_thread', id: thread.id, item });
  showProvisional({ ...created, provisional: undefined });
  return created;
}

/**
 * Asks `text` again in a branch of `thread`, for Retry and for an edited message: a fork with
 * the thread's history through `before`, the item just before the message asked again, on
 * `model` when one is chosen. The thread itself stays as it was. The message waits in the
 * outbox until the fork's history has copied, and the fork starts on it then. A thread's first
 * message has nothing before it, so its branch is a new thread in the same project, on the
 * same model. Resolves the branch's id once it exists, to open it.
 */
export async function askInBranch(
  thread: Thread,
  before: string | undefined,
  text: string,
  { model, attachments = [] }: { model?: string; attachments?: Attachment[] } = {},
): Promise<string> {
  let id: string;
  let made: Promise<unknown>;
  if (before) {
    id = (await forkThread(thread, before)).id;
    made = Promise.resolve();
  } else {
    const fresh = createThread({ projectOf: thread.id, warp: thread.warp });
    id = fresh.id;
    made = fresh.created;
  }
  const runOn = model ?? (before ? undefined : thread.model || undefined);
  const effort = thread.effort || appStore.get().config.defaultEffort;
  void made
    .then(
      async () => {
        if (runOn) await act({ action: 'set_model', id, model: runOn, effort });
        await send({ id }, text, { attachments });
      },
      // A thread its host never made was reported where it was made.
      () => {},
    )
    .catch((error: unknown) => report(error, id));
  return id;
}

/** Answers a question or a decision a thread asked: shown at once, delivered by the outbox. */
export const answer = (threadId: string, question: string, answers: Record<string, Answer>) =>
  localActions.answer(threadId, question, answers);

/** Asks the thread for more context on a question, as a message to it. */
export const explain = (threadId: string, prompt: string) => localActions.explain(threadId, prompt);

/** Allows or declines a command, an edit or a tool call a thread waits on. */
export const approve = (threadId: string, request: string, allow: boolean, forThread = false) =>
  act({
    action: 'approve',
    id: threadId,
    request,
    allow,
    answers: {},
    ...(forThread && { for_thread: true as const }),
  });

/** Sets a card in Needs you aside, or brings it back. */
export const dismissNeed = (need: NeedsHuman, dismissed = true) =>
  act({
    action: dismissed ? 'dismiss_need' : 'restore_need',
    id: need.threadId,
    need: need.id,
    version: need.version,
  });

/** Marks an action the user did as done: its card resolves. */
export const completeNeed = (need: NeedsHuman) =>
  act({ action: 'complete_need', id: need.threadId, need: need.id, version: need.version });

/** Sets aside a card about the app itself (a used-up limit, a sign-in). */
export const dismissNotice = (notice: string) => act({ action: 'dismiss_notice', notice });

function mergeInto(base: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> =
    base && typeof base === 'object' && !Array.isArray(base)
      ? { ...(base as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) delete out[key];
    else out[key] = mergeInto(out[key], value);
  }
  return out;
}

/**
 * Changes settings: shown at once, then saved by the host, which deep-merges
 * `patch` into the config file. A save that fails puts the old value back.
 */
export async function setConfig(patch: Record<string, unknown>): Promise<void> {
  const before = appStore.get().config;
  appStore.set({ config: mergeInto(before, patch) as typeof before });
  try {
    await act({ action: 'set_config', patch });
  } catch (error) {
    appStore.set({ config: before });
    throw error;
  }
}
