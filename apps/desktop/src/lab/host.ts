import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { repositoryName } from '../CloneRepository';
import type { Batch, Entry } from '../rows';
import type { Action, DailyDay, Thread, ThreadDetails, Warp } from '../types';
import type { Scene } from './scenes';

/** What a scene left unanswered, by command, so a gap in the fixtures shows up as a list. */
export interface LabReport {
  unanswered: Map<string, number>;
}

/**
 * Commands the window sends to tell the host something, and reads nothing
 * back from. The lab accepts them and does nothing.
 */
const accepted = new Set([
  'workflow schedule',
  'act',
  'attach_badge',
  'attach_resumed',
  // The browser's page is a native window, which the lab has none of: its frame stays empty.
  'browser_close',
  'browser_hide',
  'browser_navigate',
  'browser_show',
  'browser_snapshot',
  'browser_step',
  'compose_discard_draft',
  'compose_dismiss',
  'compose_dismiss_answer',
  'compose_save_draft',
  'execute_edit_command',
  'frontend_loaded',
  'open_artifact_window',
  'open_themes_folder',
  'reconnect_now',
  'release_restart',
  'reload_window',
  'set_placement_undo',
  'set_dock_icon',
  'set_edge_to_edge_full_screen',
  'set_frame_keys_ready',
  'set_menu_keys',
  'set_thread_menu',
  'set_tray_state',
  'set_window_corner_radius',
  'tail_from',
  'unwatch_document',
  'watch_document',
  'workflow bind',
  'workflow dismiss_question',
  'workflow dismiss_setup',
  'workflow import',
  'workflow refresh_prs',
  'workflow retry_setup',
  'workflow set_thread_instructions',
  'workflow sleep_thread',
  'workflow update_plan',
  'workflow wake_thread',
]);

/** Whether the lab's Safari has been let into, as in macOS's panel. */
let safariAllowed = false;
/** The sites the lab's made-up browsers are signed in to. */
const SIGNED_IN = [
  'github.com',
  'figma.com',
  'linear.app',
  'notion.so',
  'vercel.com',
  'cloudflare.com',
  'sentry.io',
  'stripe.com',
  'slack.com',
  'npmjs.com',
  'google.com',
  'example.co.uk',
];

/**
 * Moves a thread as the host does, so a drag in the lab stays where it is
 * dropped: the family goes before the thread at `position` among the others
 * of its placement, and the placement's positions are handed out again in
 * order. Returns the rows that changed.
 */
export function moveRows(rows: Batch, action: Extract<Action, { action: 'move_thread' }>): Batch {
  const threads = rows.entries
    .filter((entry) => entry.tbl === 'threads' && entry.row)
    .map((entry) => entry.row!.body as Thread)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const root = threads.find((thread) => thread.id === action.id);
  if (!root) return { ...rows, entries: [] };
  const family = new Set([root.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const thread of threads)
      if (thread.parent && family.has(thread.parent) && !family.has(thread.id)) {
        family.add(thread.id);
        grew = true;
      }
  }
  const placed = threads.filter((thread) => thread.placement === root.placement);
  const rest = placed.filter((thread) => !family.has(thread.id));
  const moving = placed.filter((thread) => family.has(thread.id));
  const order = [...rest.slice(0, action.position), ...moving, ...rest.slice(action.position)];
  const slots = placed.map((thread) => thread.position);
  const changed = order.flatMap((thread, index) => {
    const warp = thread.id === root.id ? action.warp : thread.warp;
    return thread.position === slots[index] && thread.warp === warp
      ? []
      : [{ ...thread, position: slots[index], warp }];
  });
  const entries = changed.map((thread, index) => ({
    seq: rows.through + index + 1,
    tbl: 'threads',
    key: thread.id,
    thread: thread.id,
    row: { id: thread.id, body: thread },
  }));
  return { ...rows, entries, through: rows.through + entries.length };
}

/**
 * Moves threads to another placement as the host does, so a thread or a project closed in the
 * lab goes to Closed and comes back: `family` takes the threads under the first one too, as
 * `place_with_undo` does. Returns the rows that changed.
 */
export function placeRows(
  rows: Batch,
  ids: readonly string[],
  placement: Thread['placement'],
  family = false,
): Batch {
  const threads = rows.entries
    .filter((entry) => entry.tbl === 'threads' && entry.row)
    .map((entry) => entry.row!.body as Thread);
  const moving = new Set(ids);
  for (let grew = family; grew;) {
    grew = false;
    for (const thread of threads)
      if (thread.parent && moving.has(thread.parent) && !moving.has(thread.id)) {
        moving.add(thread.id);
        grew = true;
      }
  }
  const changed = threads.filter(
    (thread) => moving.has(thread.id) && thread.placement !== placement,
  );
  const entries = changed.map((thread, index) => ({
    seq: rows.through + index + 1,
    tbl: 'threads',
    key: thread.id,
    thread: thread.id,
    row: { id: thread.id, body: { ...thread, placement } },
  }));
  return { ...rows, entries, through: rows.through + entries.length };
}

type WarpAction = Extract<
  Action,
  { action: 'create_warp' } | { action: 'update_warp' } | { action: 'delete_warp' }
>;

/**
 * Names, recolours, makes and ungroups warps as the host does, so a project renamed or
 * ungrouped in the lab changes in the sidebar: a new warp takes each thread named and the
 * threads under it, and a warp ungrouped leaves its threads where they are, in no warp. Returns
 * the rows that changed and the warp made or changed.
 */
export function warpRows(rows: Batch, action: WarpAction): { moved: Batch; warp?: Warp } {
  const threads = rows.entries
    .filter((entry) => entry.tbl === 'threads' && entry.row)
    .map((entry) => entry.row!.body as Thread);
  const warps = rows.entries
    .filter((entry) => entry.tbl === 'warps' && entry.row)
    .map((entry) => entry.row!.body as Warp);
  const changed: { tbl: string; key: string; row: Entry['row'] }[] = [];
  const rethread = (thread: Thread, warp: string | null) =>
    changed.push({
      tbl: 'threads',
      key: thread.id,
      row: { id: thread.id, body: { ...thread, warp } },
    });
  let made: Warp | undefined;
  if (action.action === 'update_warp') {
    const warp = warps.find((each) => each.id === action.warp);
    if (!warp) throw new Error(`Warp ${action.warp} not found`);
    made = {
      ...warp,
      ...(action.name !== undefined && { name: action.name }),
      ...(action.color !== undefined && { color: action.color % 14 }),
    };
    changed.push({ tbl: 'warps', key: warp.id, row: { id: warp.id, body: made } });
  } else if (action.action === 'create_warp') {
    if (warps.some((warp) => warp.name.toLowerCase() === action.name.toLowerCase()))
      throw new Error(`A warp named ${JSON.stringify(action.name)} already exists`);
    const id = `warp-lab-${rows.through + 1}`;
    made = { id, name: action.name, color: (action.color ?? warps.length) % 14 };
    changed.push({ tbl: 'warps', key: id, row: { id, body: made } });
    const moving = new Set(action.threads);
    for (let grew = true; grew;) {
      grew = false;
      for (const thread of threads)
        if (thread.parent && moving.has(thread.parent) && !moving.has(thread.id)) {
          moving.add(thread.id);
          grew = true;
        }
    }
    for (const thread of threads) if (moving.has(thread.id)) rethread(thread, id);
  } else {
    changed.push({ tbl: 'warps', key: action.warp, row: null });
    for (const thread of threads) if (thread.warp === action.warp) rethread(thread, null);
  }
  const entries = changed.map((each, index) => ({
    seq: rows.through + index + 1,
    thread: each.tbl === 'threads' ? each.key : undefined,
    ...each,
  }));
  return { moved: { ...rows, entries, through: rows.through + entries.length }, warp: made };
}

/** What the window's `create` asks for. */
interface NewInput {
  title?: string;
  untitled?: boolean;
  warp?: string;
  cwd?: string;
  model?: string;
  effort?: string;
}

/** The rows with `entries` added after `held`'s, and the batch that tells the window of them. */
function withEntries(held: Batch, entries: Batch['entries']): { held: Batch; batch: Batch } {
  const numbered = entries.map((entry, index) => ({ ...entry, seq: held.through + index + 1 }));
  const through = held.through + numbered.length;
  const latest = new Map(numbered.map((entry) => [`${entry.tbl}:${entry.key}`, entry]));
  const known = new Set(held.entries.map((entry) => `${entry.tbl}:${entry.key}`));
  return {
    held: {
      ...held,
      through,
      entries: [
        ...held.entries.map((entry) => latest.get(`${entry.tbl}:${entry.key}`) ?? entry),
        ...numbered.filter((entry) => !known.has(`${entry.tbl}:${entry.key}`)),
      ],
    },
    batch: { ...held, entries: numbered, through },
  };
}

/** A new thread's row, idle in its folder after every other thread, as `create` makes it. */
export function madeThread(held: Batch, id: string, input: NewInput) {
  const threads = held.entries
    .filter((entry) => entry.tbl === 'threads' && entry.row)
    .map((entry) => entry.row!.body as Thread);
  const title = input.title?.trim() ?? '';
  const thread: Thread = {
    id,
    title,
    untitled: !title,
    cwd: input.cwd || '/Users/dev/Projects',
    model: input.model ?? '',
    effort: input.effort ?? '',
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    unread: false,
    queuePaused: false,
    warp: input.warp ?? null,
    position: Math.max(0, ...threads.map((each) => each.position + 1)),
    lastUsedAt: new Date().toISOString(),
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
  };
  return {
    thread,
    ...withEntries(held, [
      { seq: 0, tbl: 'threads', key: id, thread: id, row: { id, body: thread } },
    ]),
  };
}

/** What `details` answers for a thread the lab made: nothing done in it yet. */
export function madeDetails(thread: Thread): ThreadDetails {
  return {
    thread,
    workspaces: [],
    milestones: [],
    prs: [],
    referencePrs: [],
    journal: [],
    stats: {
      edits: 0,
      added: 0,
      removed: 0,
      files: [],
      usage: null,
      context: null,
      commands: 0,
      skillsRead: [],
      head: null,
    },
  };
}

/** Thread `id`'s row in `held`, if the lab made it. */
function heldThread(held: Batch, id: string, made: Set<string>): Thread | undefined {
  if (!made.has(id)) return undefined;
  const entry = held.entries.find((each) => each.tbl === 'threads' && each.key === id);
  return entry?.row?.body as Thread | undefined;
}

/** `held` with thread `id`'s row changed by `patch`. */
function rethreadRow(held: Batch, id: string, patch: Partial<Thread>) {
  const entry = held.entries.find((each) => each.tbl === 'threads' && each.key === id);
  if (!entry?.row) return { held, batch: { ...held, entries: [] } };
  const body = { ...(entry.row.body as Thread), ...patch };
  return withEntries(held, [{ ...entry, row: { id, body } }]);
}

/** A recorded failure: the host threw this, and the lab throws it again. */
function replay(answer: unknown, asked?: Record<string, unknown>): unknown {
  // A scene may work an answer out from what was asked, as for a window of time.
  if (typeof answer === 'function') return replay((answer as (a: unknown) => unknown)(asked));
  if (answer && typeof answer === 'object' && '__error' in answer)
    throw new Error(String(answer.__error));
  return answer;
}

/**
 * A pull request for any GitHub PR link a chat shows, so its preview card has something to
 * show: an even number is merged, an odd one open with its checks passed.
 */
function labPullRequest(url: string) {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  if (!match) return { __error: 'Not a pull request link' };
  const number = Number(match[3]);
  const merged = number % 2 === 0;
  return {
    pr: {
      id: `lab-pr-${number}`,
      url,
      title: merged ? 'Read tides from the new station feed' : 'Cache forecasts for ten minutes',
      number,
      state: merged ? 'MERGED' : 'OPEN',
      isDraft: false,
      headRefName: merged ? 'station-feed' : 'forecast-cache',
      headRefOid: '0000000000000000000000000000000000000000',
      baseRefName: 'main',
      reviewDecision: merged ? 'APPROVED' : 'REVIEW_REQUIRED',
      checks: 'passed',
      mergeable: merged ? 'UNKNOWN' : 'MERGEABLE',
      mergedAt: merged ? new Date(Date.now() - 86_400_000).toISOString() : null,
    },
  };
}

/** Today's Daily page with nothing on it, or the asked day's. */
function emptyDay(date: unknown): DailyDay {
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
  return {
    date: typeof date === 'string' && date ? date : today,
    today,
    blocks: [],
    pages: [],
    unread: 0,
    unreadDates: [],
  };
}

/**
 * Answers the window's calls from a scene, in place of the daemon. Plugin
 * calls (window, dialog, opener, clipboard) succeed and do nothing; events
 * work in-process, so the lab can emit what a host would.
 */
export function installHost(scene: Scene): LabReport {
  const report: LabReport = { unanswered: new Map() };
  const slow = Number(new URLSearchParams(location.search).get('slow')) || 0;
  const miss = (command: string) => {
    report.unanswered.set(command, (report.unanswered.get(command) ?? 0) + 1);
    console.warn(`lab: no answer for ${command}`);
    return null;
  };
  // The thread rows as the lab's host holds them, moved by the window's drags.
  let held = scene.commands.rows as Batch | undefined;
  /** What each Undo the lab handed out takes back. */
  const undos = new Map<string, { ids: string[]; from: Thread['placement'] }>();
  let previews = 0;
  let saved = 0;
  const madeIds = new Set<string>();
  mockWindows('main');
  mockIPC(
    (command, payload) => {
      const args =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      // A browser tab has no desktop behind it, so the chrome stays solid here.
      if (command === 'plugin:window|set_effects') throw new Error('No window effects in the lab');
      if (command.startsWith('plugin:')) return null;
      if (command === 'backend') {
        const method = String(args.method);
        const params = (args.params ?? {}) as Record<string, unknown>;
        const perThread = scene.threads[String(params.threadId)];
        if (perThread && method in perThread) return replay(perThread[method], params);
        if (method in scene.backend) return replay(scene.backend[method], params);
        // A scene without Daily has an empty page: the new app's Chief counts its unread items.
        if (method === 'daily' && !params.page) return emptyDay(params.date);
        return miss(`backend ${method}`);
      }
      if (command === 'workflow') {
        // Reads are in the scene, a thread's under its id and the rest under ''.
        const perThread = scene.threads[String(args.threadId ?? '')];
        const operation = String(args.operation);
        const answer = () => {
          if (perThread && operation in perThread)
            return replay(perThread[operation], (args.input ?? {}) as Record<string, unknown>);
          if (operation === 'share_list') return { shares: [] };
          // A thread made here has its details, as the host's would.
          const made =
            operation === 'details' && held && heldThread(held, String(args.threadId), madeIds);
          if (made) return madeDetails(made);
          // A scene without artifacts has none: the new app's Chief counts unread ones.
          if (operation === 'plans') return { plans: [] };
          // Nor decisions: a project's Decisions tab says what will land there.
          if (operation === 'decisions') return { decisions: [] };
          if (operation === 'pr_preview')
            return replay(
              labPullRequest(String((args.input as { url?: unknown } | undefined)?.url)),
            );
          return accepted.has(`workflow ${operation}`) ? null : miss(`workflow ${operation}`);
        };
        // A thread the window makes is made, in its folder, as the host would make it.
        if (operation === 'create' && held && !(perThread && operation in perThread)) {
          const made = madeThread(held, String(args.threadId), (args.input ?? {}) as NewInput);
          madeIds.add(made.thread.id);
          held = made.held;
          void emit('river-pilot-rows', made.batch);
          return made.thread;
        }
        // `&slow=1500` holds session imports that long, to watch them search and bring over.
        if (slow && (operation === 'import_candidates' || operation === 'import'))
          return new Promise((resolve) => setTimeout(resolve, slow)).then(answer);
        return answer();
      }
      if (command === 'transcript_page') {
        const threadId = String(args.threadId);
        return scene.transcripts[threadId] ?? { threadId, items: [], related: [], before: null };
      }
      const action = command === 'act' ? (args.action as Action | undefined) : undefined;
      // Closing, Undo and Reopen move rows as the host's would.
      if (
        held &&
        (action?.action === 'place_with_undo' ||
          action?.action === 'undo_placement' ||
          action?.action === 'set_placement')
      ) {
        let moved: Batch;
        if (action.action === 'place_with_undo') {
          moved = placeRows(held, [action.id], action.placement, true);
          undos.set(action.token, {
            ids: moved.entries.map((entry) => entry.key),
            from: action.from,
          });
        } else if (action.action === 'undo_placement') {
          const taken = undos.get(action.token);
          undos.delete(action.token);
          if (!taken) return null;
          moved = placeRows(held, taken.ids, taken.from);
        } else moved = placeRows(held, [action.id], action.placement);
        const latest = new Map(moved.entries.map((entry) => [entry.key, entry]));
        held = {
          ...held,
          through: moved.through,
          entries: held.entries.map((entry) =>
            entry.tbl === 'threads' ? (latest.get(entry.key) ?? entry) : entry,
          ),
        };
        void emit('river-pilot-rows', moved);
        return null;
      }
      if (
        held &&
        (action?.action === 'create_warp' ||
          action?.action === 'update_warp' ||
          action?.action === 'delete_warp')
      ) {
        const { moved, warp } = warpRows(held, action);
        const latest = new Map(moved.entries.map((entry) => [`${entry.tbl}:${entry.key}`, entry]));
        const known = new Set(held.entries.map((entry) => `${entry.tbl}:${entry.key}`));
        held = {
          ...held,
          through: moved.through,
          entries: [
            ...held.entries.map((entry) => latest.get(`${entry.tbl}:${entry.key}`) ?? entry),
            ...moved.entries.filter((entry) => !known.has(`${entry.tbl}:${entry.key}`)),
          ],
        };
        void emit('river-pilot-rows', moved);
        return warp ?? null;
      }
      // Acts for me marks the thread, as the host's would, so a Chief started here is the Chief.
      if (held && action?.action === 'set_delegate') {
        const moved = rethreadRow(held, action.id, { delegate: action.delegate });
        held = moved.held;
        void emit('river-pilot-rows', moved.batch);
        return null;
      }
      if (held && action?.action === 'move_thread') {
        const moved = moveRows(held, action);
        const latest = new Map(moved.entries.map((entry) => [entry.key, entry]));
        held = {
          ...held,
          through: moved.through,
          entries: held.entries.map((entry) =>
            entry.tbl === 'threads' ? (latest.get(entry.key) ?? entry) : entry,
          ),
        };
        void emit('river-pilot-rows', moved);
        return null;
      }
      // The lab has no `river-pilot-page:` scheme: a blob URL shows the same bytes in the same sandbox.
      if (command === 'page_preview_open' && !(command in scene.commands)) {
        const html = String(args.html ?? '');
        const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
        return { session: `lab-preview-${++previews}`, url, sha256: '' };
      }
      if (command === 'page_preview_close' && !(command in scene.commands)) return null;
      // Every local server answers but the one at port 9999.
      if (command === 'local_page_answers') return !String(args.url).includes(':9999');
      // Made-up browsers and sites. The keys of the second are refused, as if the user said no.
      if (command === 'sign_in_browsers')
        return [
          { id: 'dia/Default', browser: 'Dia' },
          { id: 'chrome/Default', browser: 'Chrome' },
          { id: 'safari/Default', browser: 'Safari' },
        ];
      if (command === 'sign_in_sites') {
        if (args.source === 'safari/Default' && !safariAllowed)
          return Promise.reject({ kind: 'access' });
        return SIGNED_IN;
      }
      if (command === 'sign_in_allow') {
        safariAllowed = true;
        return new Promise((resolve) => setTimeout(() => resolve(true), 900));
      }
      if (command === 'sign_in_clear') return null;
      if (command === 'sign_in_sync')
        return new Promise((resolve, reject) =>
          setTimeout(
            () =>
              args.source === 'chrome/Default'
                ? reject({ kind: 'denied' })
                : resolve({ at: Date.now(), cookies: 12, reload: false }),
            900,
          ),
        );
      // A clone takes a moment, then lands in ~/Projects as the host's would.
      if (command === 'clone_repository' && !(command in scene.commands)) {
        const name = repositoryName(String(args.repository ?? ''));
        if (!name) throw new Error('Enter a repository URL, or owner/name for GitHub.');
        const parent = typeof args.parent === 'string' ? args.parent : '/Users/dev/Projects';
        return new Promise((resolve) => setTimeout(() => resolve(`${parent}/${name}`), 900));
      }
      // The lab keeps no files and sees no names: a saved attachment is named by its first bytes.
      if (command === 'save_attachment' && payload instanceof Uint8Array) {
        const id = ++saved;
        // The host names a saved file by its SHA-256; any 64 hex digits read as one.
        const path = `/lab/attachments/${String(id).padStart(64, '0')}`;
        return payload[0] === 0x89 && payload[1] === 0x50
          ? { path: `${path}.png`, name: `picture-${id}.png`, mediaType: 'image/png' }
          : { path: `${path}.txt`, name: `notes-${id}.txt`, mediaType: 'text/plain' };
      }
      if (command in scene.commands) return replay(scene.commands[command], args);
      return accepted.has(command) ? null : miss(command);
    },
    { shouldMockEvents: true },
  );
  return report;
}
