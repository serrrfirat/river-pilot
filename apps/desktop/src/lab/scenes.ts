import { emit } from '@tauri-apps/api/event';
import type { SettingsPage } from '../Settings';
import type { Destination } from '../destinations';
import type { FileDocument } from '../fileBuffer';
import type { Batch } from '../rows';
import type { TranscriptPage } from '../transcripts';
import type {
  Artifact,
  Config,
  Item,
  ModelList,
  KeyAction,
  NeedsHuman,
  NeedsYouNotice,
  PhoneOfferState,
  PlanSummary,
  Schedule,
  Snapshot,
  Thread,
} from '../types';
import type { WelcomeState } from '../Welcome';
import { stateScene } from './fixtures/states';
import {
  goneStatus,
  movingStatus,
  phonesBackend,
  phonesConnections,
  phonesStatus,
  waitingPhone,
} from './fixtures/phones';
import { CHIEF, crowdedScene, looseScene, populatedScene, staffScene } from './fixtures/populated';
import { chiefEvening } from './fixtures/chiefDecisions';
import { chiefMorning } from './fixtures/chiefOfStaff';
import { flightAnalytics, flightScene } from './fixtures/flight';
import { historyReport } from './fixtures/history';
import { imagesReply } from './fixtures/images';
import { machinesBackend } from './fixtures/machines';
import { connectorsBackend, connectorTurn } from './fixtures/connectors';
import {
  examplePreset,
  exampleSignIn,
  firstRunLab,
  LAB_CHIEF_HOME,
  labProviders,
  providersLab,
} from './fixtures/providers';
import {
  artifactCommentReads,
  artifactDataReads,
  artifactModelAnswers,
  artifactReads,
  artifactVersionReads,
  labArtifacts,
} from './fixtures/artifacts';
import { claudeAccountLab } from './fixtures/claudeAccount';
import { claudeArtifactsLab } from './fixtures/claudeArtifacts';
import { dailyLab } from './fixtures/daily';
import { pullNeeds, pullReads } from './fixtures/pullRequests';
import { memoryLab } from './fixtures/memory';
import { decisionsLab } from './fixtures/decisions';
import { labLinkPreview, labPlan, linksPage } from './fixtures/links';
import { usageAnalytics, usageProviders } from './fixtures/usage';
import composer from './fixtures/composer.json';
import { emptyStatus, emptyWork, inboxNeeds } from './fixtures/inbox';
import palette from './fixtures/palette.json';
import { inboxItems } from './fixtures/inboxItems';
import { modelHistory, modelInbox, modelPrs, modelStatus, modelTeam } from './fixtures/modelTeam';
import { overviewPrs, overviewRows, overviewStatus } from './fixtures/overview';
import type { Protection } from '../next/settings/ProtectedThreads';
import exits from './fixtures/exit.json';
import changes from './fixtures/changes.json';
import recorded from './fixtures/tidewatch.json';
import waiting from './fixtures/waiting.json';
import userThemes from './fixtures/userThemes.json';

/** What the daemon answers at startup, as the window reads it. */
type StartupSnapshot = Omit<Snapshot, 'activity'> & {
  config: Config;
  configPath: string;
  home: string;
  welcome: WelcomeState;
  /** Cards only the user can act on, such as a sign-in that ran out. */
  notices?: NeedsYouNotice[];
};

/** Everything the window can ask the lab host for. */
export interface Scene {
  /** One line for the lab's index. */
  about: string;
  /** Answers by command name; `rows` and `snapshot` are the two the window starts from. */
  commands: Record<string, unknown>;
  /** Answers to `backend` calls, by method. */
  backend: Record<string, unknown>;
  transcripts: Record<string, TranscriptPage>;
  /** A thread's own reads, by thread and then by `workflow` operation or `backend` method. */
  threads: Record<string, Record<string, unknown>>;
  /** The thread the window opens on. */
  selected: string | null;
  /** The Settings page the lab selects after opening the dialog. */
  settingsPage?: SettingsPage;
  /** The destination the main pane opens on, in place of that thread's conversation. */
  destination?: Destination;
  /** A shortcut action the lab runs once the window listens, to open a dialog. */
  runs?: KeyAction;
  /** The lab keeps the scene changing once the window is up, as a busy host would (`flightSim.ts`). */
  simulates?: boolean;
}

// Recorded from a development build working in a small sample project, with
// paths, logins and hosts replaced. The casts are the one place the lab trusts
// the recording over the types; a field the window needs and the recording
// lacks shows up as a broken scene.
const rows = recorded.rows as unknown as Batch;
const recordedSnapshot = recorded.snapshot as unknown as StartupSnapshot;
// The projects folder is the Chief's own, as first run makes it: the sample project the threads
// were recorded in is a project of its own, not where threads in no project start.
const snapshot: StartupSnapshot = {
  ...recordedSnapshot,
  config: { ...recordedSnapshot.config, defaultWorkspace: LAB_CHIEF_HOME },
};
const transcripts = recorded.transcripts as unknown as Record<string, TranscriptPage>;

/** Sessions other tools left on the lab's machine, for first-run setup to offer. */
const recentSessions = [
  ['claude', 'Fix the flaky retry test in the scheduler', 'scheduler', '2026-11-24'],
  ['claude', 'Add pagination to the orders endpoint', 'storefront', '2026-11-24'],
  ['claude', 'Why does the build cache miss on CI?', 'backend', '2026-11-23'],
  ['codex', 'Port the settings page to the new form components', 'dashboard', '2026-11-22'],
  ['claude', 'Draft the migration plan for Postgres 17', 'infra', '2026-11-21'],
  ['codex', 'Trim the bundle: lazy-load the chart library', 'dashboard', '2026-11-20'],
  ['claude', 'Review the auth middleware for token reuse', 'storefront', '2026-11-18'],
  ['codex', 'Write release notes for 4.2', 'mobile', '2026-11-17'],
].map(([source, title, folder, day], index) => ({
  source,
  path: `/Users/sam/.${source}/sessions/lab-${index}.jsonl`,
  // One ran in a worktree Claude Code made: it still belongs to its repository's project.
  cwd:
    index === 6
      ? '/Users/sam/Code/storefront/.claude/worktrees/auth-review'
      : `/Users/sam/Code/${folder}`,
  title,
  modified: `${day}T09:00:00Z`,
  project: folder,
  session: `lab-${index}`,
  // Spawned from the pagination session, so the list nests it there.
  ...(index === 6 ? { parent: 'lab-1' } : {}),
  // Brought over before.
  ...(index === 7 ? { imported: true } : {}),
}));

const startup = {
  initialize: 0,
  frontend_ready: 0,
  startup_migration: null,
  launch_committed: true,
  compose_load: { drafts: [], pending: [], answers: [] },
  take_notification_target: null,
  take_link: null,
  app_notices: [],
  third_party_notices: null,
  retired_shared_profiles: [],
  vendor_sign_ins: [],
  swipe_between_pages: false,
  simulator_is_local_daemon: false,
  suggest_next_message: null,
  history_state: { answers: true, record: { state: 'none', id: null, serving: true } },
  extension_metadata: { flavor: { id: 'lab', productName: 'River Pilot' }, modules: [] },
  check_update: null,
  user_themes: { folder: '/Users/sam/.config/river-pilot/themes', files: [] },
  ...recorded.commands,
};

/** Example's data sharing, offered and off, in the words a service might use. */
const exampleSharing = {
  account: 'example',
  name: 'Example',
  signIn: 1,
  offered: true,
  enabled: false,
  version: 2,
  revision: 0,
  title: 'Share your model traces with Example',
  disclosure:
    'Example’s free models in River Pilot are available while you share your model traces with Example.\n\nWhat is shared: the requests River Pilot sends to Example’s free models and the models’ responses, including your messages and the files and tool output in your conversations. Text that looks like a secret, such as a password or an API key, is removed before a trace is stored; other information, including personal information, is kept as sent.\n\nHow it is used: to improve Example’s models and River Pilot, including training and evaluating models. Data already used to train a model cannot be removed from it.\n\nDon’t use free models on code or data you aren’t allowed to share with Example.\n\nYou can stop sharing at any time in River Pilot’s settings. Sharing stops with your next request, and so does access to the free models.',
  policyUrl: 'https://example.com/privacy',
  asked: false,
  promotion: {
    title: 'Free Kimi 3.1 Pro',
    label: 'Launch offer',
    text: 'Up to $200/mo of Kimi 3.1 Pro at no cost while you share your model traces. Rolling 5-hour & 7-day usage limits and terms apply.',
    models: ['kimi-3.1-pro'],
  },
};

function scene(
  about: string,
  state: {
    rows: Batch;
    snapshot: StartupSnapshot;
    selected: string | null;
    settingsPage?: SettingsPage;
    transcripts?: Record<string, TranscriptPage>;
    destination?: Destination;
    /** Threads whose recorded messages the scene leaves out. */
    unwritten?: string[];
    /** Reads that belong to no thread, over the recorded and empty ones. */
    reads?: Record<string, unknown>;
    commands?: Record<string, unknown>;
    backend?: Record<string, unknown>;
  },
): Scene {
  const shown = { ...transcripts, ...state.transcripts };
  return {
    about,
    commands: { ...startup, ...state.commands, rows: state.rows, snapshot: state.snapshot },
    backend: {
      provider_limits: { accounts: [], limits: [] },
      provider_wallets: { accounts: [], wallets: [] },
      ...claudeAccountLab(state.snapshot.config),
      ...claudeArtifactsLab(),
      provider_sharing: { accounts: [], offers: [] },
      provider_billing: { accounts: [], billing: [] },
      web_search: { configured: false, today: 0, dailyLimit: 100, threadDailyLimit: 10 },
      model_route: ({ model }: { model: string }) => ({
        model,
        provider: 'example',
        providerName: 'Example',
        baseUrl: 'https://models.example.com/v1',
        api: 'Responses',
        auth: 'session:example',
      }),
      ...(state.backend ?? recorded.backend),
    },
    transcripts: Object.fromEntries(
      Object.entries(shown).filter(([id]) => !state.unwritten?.includes(id)),
    ),
    threads: {
      ...recorded.threads,
      '': {
        ...recorded.threads[''],
        activity: emptyWork,
        status_activity: emptyStatus,
        import_candidates: recentSessions,
        share_providers: { providers: [] },
        share_byo: { providers: [] },
        ...state.reads,
      },
    },
    selected: state.selected,
    settingsPage: state.settingsPage,
    destination: state.destination,
  };
}

const finishedFix = snapshot.threads.find((thread) => thread.title.startsWith('Fix '))?.id ?? null;
const stationWork = snapshot.threads.find((thread) => thread.title.startsWith('Add '))?.id ?? null;

/** The station thread with `items` as its transcript, for a scene where it waits on the user. */
function stationWaits(items: Item[]) {
  const id = stationWork ?? '';
  return {
    rows,
    snapshot,
    selected: stationWork,
    transcripts: { ...transcripts, [id]: { ...transcripts[id], items } },
  };
}
const station = transcripts[stationWork ?? '']?.items ?? [];
const asked = station.findIndex((item) => item.kind === 'question');
/** The thread as it stood when it asked: the recorded question, not yet answered. */
const unanswered: Item[] = station.slice(0, asked + 1).map((item) =>
  item.kind === 'question' && item.request
    ? {
        ...item,
        state: 'pending',
        request: {
          ...item.request,
          questions: item.request.questions?.map((question) => ({
            ...question,
            answer: undefined,
          })),
        },
      }
    : item,
);
const approvals = (waiting.approvals as unknown as Item[]).map((item) => ({
  ...item,
  threadId: stationWork ?? '',
}));

/** The recording with its threads changed in order, in the rows and the snapshot alike. */
function withThreads(patches: Partial<Thread>[]) {
  const patch = (thread: Thread) => ({
    ...thread,
    ...patches[snapshot.threads.findIndex((each) => each.id === thread.id)],
  });
  return {
    rows: {
      ...rows,
      entries: rows.entries.map((entry) =>
        entry.tbl === 'threads' && entry.row
          ? { ...entry, row: { ...entry.row, body: patch(entry.row.body as Thread) } }
          : entry,
      ),
    },
    snapshot: { ...snapshot, threads: snapshot.threads.map(patch) },
  };
}
/**
 * A signed Main build, as `update_status` answers, with a newer build
 * staged over it when `staged`.
 */
function signedBuild(staged: boolean) {
  return {
    currentBuildId: '261124-3f9c2a1e',
    development: false,
    installedChannel: 'main',
    channel: 'main',
    available: staged
      ? { buildId: '261125-8d41b07c', channel: 'main', notes: null, stagedAt: 1_795_640_000 }
      : null,
    phase: staged ? 'ready' : 'idle',
    received: 0,
    total: null,
    error: null,
  };
}
/** The sample project mid-work: a thread running, one asking, and pull requests in every group. */
const working = {
  rows: overviewRows(rows),
  snapshot: { ...snapshot, needsHuman: inboxNeeds(snapshot.threads) },
  selected: finishedFix,
  reads: { pr_index: overviewPrs(snapshot.threads), status_activity: overviewStatus },
};
/** The rule behind each recorded approval; the last is a tool no setting holds. */
const reasons: Record<string, string> = {
  'lab-approval-command': 'shell',
  'lab-approval-edit': 'edits',
};
/** The station thread's row with `allowed` set, wherever the window reads the row. */
function stationAllows(allowed: string[]) {
  const grant = <T extends { id: string }>(thread: T): T =>
    thread.id === stationWork ? { ...thread, allowed } : thread;
  return {
    rows: {
      ...rows,
      entries: rows.entries.map((entry) =>
        entry.key === stationWork && entry.row
          ? { ...entry, row: { ...entry.row, body: grant(entry.row.body as Thread) } }
          : entry,
      ),
    } as Batch,
    snapshot: { ...snapshot, threads: snapshot.threads.map(grant) },
  };
}
/** The recorded daemon, saying it can allow a rule for the rest of a thread. */
const grantingDaemon = {
  ...recorded.backend,
  attach: {
    ...recorded.backend.attach,
    daemon: {
      ...recorded.backend.attach.daemon,
      capabilities: [...recorded.backend.attach.daemon.capabilities, 'approve_for_thread'],
    },
  },
};
const none = { rows: { ...rows, entries: [] }, selected: null };
const [first] = snapshot.threads;

/** The recording with one thread in the middle of a turn, and Tab set to send after it. */
function running(id: string, also: Partial<Thread> = {}) {
  const turn = { status: 'running', activeTurn: true, ...also };
  return {
    rows: {
      ...rows,
      entries: rows.entries.map((entry) =>
        entry.key === id && entry.row
          ? { ...entry, row: { ...entry.row, body: { ...(entry.row.body as object), ...turn } } }
          : entry,
      ),
    } as Batch,
    snapshot: {
      ...snapshot,
      config: { ...snapshot.config, sendAfterTurn: { enabled: true } },
      threads: snapshot.threads.map((thread) =>
        thread.id === id ? { ...thread, ...turn } : thread,
      ),
    } as StartupSnapshot,
    selected: id,
  };
}

/** The station thread's recording up to its last step of work, before the reply that folded it. */
const liveSteps = station.slice(
  0,
  station.findLastIndex((item) => item.kind === 'tool' || item.kind === 'reasoning') + 1,
);
const planned = composer.plan.threadId;
const reads = recorded.threads as Record<string, Record<string, unknown>>;
const composing = scene(
  'A running turn with a plan: Stop, the send hint, the plan strip, and @ completing files.',
  running(planned),
);

const opened = scene('Four threads in a sample project. A finished fix is open.', {
  rows,
  snapshot,
  selected: finishedFix,
});

/** The recording with some of its threads in other states, by thread title. */
function withTitled(patches: Record<string, Partial<Thread>>) {
  const patched = (thread: Thread) => ({ ...thread, ...patches[thread.title] });
  return {
    rows: {
      ...rows,
      entries: rows.entries.map((entry) =>
        entry.tbl === 'threads' && entry.row
          ? { ...entry, row: { ...entry.row, body: patched(entry.row.body as Thread) } }
          : entry,
      ),
    },
    snapshot: { ...snapshot, threads: snapshot.threads.map(patched) },
  };
}

function emptyPage(destination: Destination, about: string) {
  return scene(about, {
    ...none,
    snapshot: { ...snapshot, threads: [], needsHuman: [] },
    destination,
    reads: { pr_index: { prs: [], threads: [] } },
  });
}

function sampleFiles() {
  type FileRequest = { cwd: string; path: string };
  const saved = new Map<string, FileDocument>();
  let revision = 0;
  function read({ cwd, path }: FileRequest): FileDocument {
    const absolute = path.startsWith('/') ? path : `${cwd}/${path}`;
    const name = absolute.slice(cwd.length + 1);
    const content =
      name === 'README.md'
        ? '# Tidewatch\n\nCompare the tidal range at nearby stations.\n'
        : name === 'package.json'
          ? '{ "name": "tidewatch" }\n'
          : `// ${name}\nexport const stations = ["Marina", "Point", "Bay"];\n`;
    return saved.get(absolute) ?? { path: absolute, content, hash: `sample:${name}` };
  }
  return {
    list_workspace_files: composer.files,
    preview_document: (args: FileRequest) => ({ kind: 'text', document: read(args) }),
    watch_document: read,
    read_document: read,
    write_document: (args: FileRequest & { content: string }) => {
      const { path } = read(args);
      const document = { path, content: args.content, hash: `edit:${++revision}` };
      saved.set(path, document);
      return { status: 'saved', document };
    },
  };
}

function documentScene(kind: 'plan' | 'brief'): Scene {
  let document: Artifact =
    kind === 'plan'
      ? (composer.plan as Artifact)
      : {
          id: 'ab52ec04-c41f-4af1-9390-db174f101a36',
          threadId: planned,
          revision: 1,
          kind,
          title: 'Tide station comparison',
          summary: 'The third station has the largest range.',
          at: composer.plan.at,
          text: '## Tidal range\n\nThe third station has the **largest range**.\n\n| Station | Low | High |\n|---|---:|---:|\n| Marina | 0.4 m | 2.1 m |\n| Point | 0.3 m | 2.5 m |\n| Bay | 0.1 m | 3.2 m |\n\n## Next reading\n\nRepeat the measurements at the same time tomorrow.',
        };
  function update(input: {
    name?: string;
    overview?: string;
    plan?: string;
    todos?: Artifact['todos'];
    state?: Artifact['state'];
  }) {
    document = {
      ...document,
      revision: document.revision + 1,
      title: input.name ?? document.title,
      summary: input.overview ?? document.summary,
      text: input.plan ?? document.text,
      todos: input.todos ?? document.todos,
      state: input.state ?? document.state,
    };
    return document;
  }
  const title = snapshot.threads.find((thread) => thread.id === planned)!.title;
  const base = scene(
    kind === 'plan'
      ? 'An active plan in the workspace with its task checklist.'
      : 'A Markdown brief in the workspace with headings and a table.',
    {
      ...withTitled({ [title]: { document: `artifact:${document.id}` } }),
      selected: planned,
      reads: { plans: () => ({ plans: [document] }), plan: () => document },
    },
  );
  return {
    ...base,
    threads: {
      ...base.threads,
      [planned]: {
        ...reads[planned],
        details: () => ({ ...(reads[planned].details as object), artifacts: [document] }),
        [kind === 'plan' ? 'update_plan' : 'update_note']: update,
      },
    },
  };
}

/** `base` with the daemon's derived views replaced: outstanding requests and closable threads. */
function withViews(base: Scene, views: unknown): Scene {
  return { ...base, commands: { ...base.commands, views } };
}

const [welcome, fix, explain, stationThread] = snapshot.threads;
const waitingOn = [fix, explain].map((target) => ({
  id: `lab-request-${target.id}`,
  callerId: welcome.id,
  threadId: target.id,
  state: 'active',
  summary: '',
}));
const inbox = inboxItems(snapshot.threads, rows);

/** `threads` with the Changes tab open on the finished fix, as a daemon that reads diffs shows it. */
function changesScene(): Scene {
  const base = scene('A finished fix with its Changes tab open: five files against main.', {
    rows: {
      ...rows,
      entries: rows.entries.map((entry) =>
        entry.key === finishedFix && entry.row
          ? {
              ...entry,
              row: { ...entry.row, body: { ...(entry.row.body as object), document: 'changes' } },
            }
          : entry,
      ),
    },
    snapshot: {
      ...snapshot,
      threads: snapshot.threads.map((thread) =>
        thread.id === finishedFix ? { ...thread, document: 'changes' } : thread,
      ),
    },
    selected: finishedFix,
  });
  const { attach } = recorded.backend;
  return {
    ...base,
    backend: {
      ...base.backend,
      attach: {
        ...attach,
        daemon: { ...attach.daemon, capabilities: [...attach.daemon.capabilities, 'thread_diff'] },
      },
    },
    threads: finishedFix
      ? { ...base.threads, [finishedFix]: { ...base.threads[finishedFix], thread_diff: changes } }
      : base.threads,
  };
}

/** The sample project in a busy week, each sample thread answering reads as its source does. */
function populated(): Scene {
  const { threadReads, ...state } = populatedScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
    stationWork,
  );
  const chief = state.snapshot.threads.find((thread) => thread.id === CHIEF)!;
  const { page, needs } = chiefMorning(chief, state.snapshot.threads);
  const base = scene(
    'A busy week with a Chief of Staff: threads at work, asking, delegating, sleeping and failed, with a backlog and retired ones.',
    {
      ...state,
      snapshot: { ...state.snapshot, needsHuman: needs },
      transcripts: { ...state.transcripts, [CHIEF]: page },
    },
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

/**
 * Which computer a thread runs on, in the new app: two of the busy week's threads run on other
 * computers and wear their marks in the sidebar; the rest run here and look as they always do.
 * With `down`, build-box has stopped answering.
 */
/** The Chief's Schedules tab: work on this computer, build-box and mac-mini, one of it paused. */
function schedulesScene(down = false): Scene {
  const base = whereScene(down);
  const snapshot = base.commands.snapshot as StartupSnapshot;
  const batch = base.commands.rows as Batch;
  const titled = (title: string) =>
    snapshot.threads.find((thread) => thread.title === title)?.id ?? '';
  const chief = snapshot.threads.find((thread) => thread.delegate)?.id ?? '';
  // The next `hour`:`minute` in this browser, at least `days` from now, so the times stay ahead.
  const ahead = (days: number, hour: number, minute = 0) => {
    const at = new Date();
    at.setDate(at.getDate() + days);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
    return at.toISOString();
  };
  const now = new Date();
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1, 10);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const createdAt = '2026-11-20T09:00:00Z';
  const schedules: Record<string, Schedule[]> = {
    [chief]: [
      {
        id: 'sch-overnight',
        title: 'What changed overnight',
        prompt:
          'Sum up what every project’s threads finished since yesterday evening, in five lines or fewer. Put anything that needs me first.',
        when: { times: ['09:00'], days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
        timezone,
        nextAt: ahead(1, 9),
        createdAt,
        lastAt: ahead(-1, 9),
      },
      {
        id: 'sch-invoices',
        title: 'Remind me to send invoices',
        prompt: 'Remind me to send this month’s invoices, and list the clients still open.',
        when: { times: ['10:00'], monthDay: 1 },
        timezone,
        nextAt: firstOfMonth.toISOString(),
        createdAt,
      },
    ],
    [titled('Triage the flaky checkout e2e')]: [
      {
        id: 'sch-e2e',
        title: 'Run the checkout tests',
        prompt:
          'Run the checkout end-to-end tests on main three times. If one fails, find out why and tell me in two lines. Say nothing if they pass.',
        when: { times: ['02:00'] },
        timezone,
        nextAt: ahead(1, 2),
        createdAt,
        lastAt: ahead(-1, 2),
      },
    ],
    [titled('Fix formatDuration rounding')]: [
      {
        id: 'sch-deps',
        title: 'Check for dependency updates',
        prompt: 'Look for security updates to our dependencies and open a pull request for each.',
        when: { times: ['08:30'], days: ['mon'] },
        timezone,
        nextAt: ahead(3, 8, 30),
        paused: true,
        createdAt,
      },
    ],
  };
  const withSchedules = <T extends { id: string }>(thread: T) =>
    schedules[thread.id] ? { ...thread, schedules: schedules[thread.id] } : thread;
  return {
    ...base,
    about: down
      ? 'The Chief’s Schedules tab (open with &app=next) with build-box not answering: its schedule still runs there but can’t be changed from here.'
      : 'The Chief’s Schedules tab (open with &app=next): work that starts by itself on this computer, build-box and mac-mini, the next to run first and the paused one last.',
    commands: {
      ...base.commands,
      snapshot: { ...snapshot, threads: snapshot.threads.map(withSchedules) },
      rows: {
        ...batch,
        entries: batch.entries.map((entry) =>
          entry.row && schedules[entry.key]
            ? { ...entry, row: { ...entry.row, body: withSchedules(entry.row.body as Thread) } }
            : entry,
        ),
      },
    },
  };
}

function whereScene(down = false): Scene {
  const base = populated();
  const others = base.commands.snapshot as StartupSnapshot;
  const batch = base.commands.rows as Batch;
  const titled = (title: string) =>
    others.threads.find((thread) => thread.title === title)?.id ?? '';
  const away: Record<string, string> = {
    [titled('Triage the flaky checkout e2e')]: 'box-host',
    [titled('Fix formatDuration rounding')]: 'mini-host',
  };
  const placed = <T extends { id: string }>(thread: T) =>
    away[thread.id] ? { ...thread, host: away[thread.id] } : thread;
  const rowsPlaced: Batch = {
    ...batch,
    entries: batch.entries.map((entry) =>
      entry.row && away[entry.key]
        ? { ...entry, row: { ...entry.row, body: placed(entry.row.body as Thread) } }
        : entry,
    ),
  };
  const capabilities = [...recorded.backend.attach.daemon.capabilities, 'page_tunnel'];
  return {
    ...base,
    about: down
      ? 'Which computer a thread runs on (open with &app=next), with build-box not answering: its thread’s mark turns amber and its header says it was last seen working.'
      : 'Which computer a thread runs on (open with &app=next): a thread on build-box and one on mac-mini wear their computer’s mark at the end of the row; the header names the computer and opens to its link. Its browser opens a page of mac-mini’s own.',
    commands: {
      ...base.commands,
      rows: rowsPlaced,
      snapshot: { ...others, threads: others.threads.map(placed) },
    },
    backend: {
      ...base.backend,
      attach: {
        ...recorded.backend.attach,
        daemon: { ...recorded.backend.attach.daemon, capabilities },
      },
      // What mac-mini serves on its own localhost comes through another port here.
      host_page: { answers: true, port: 61234 },
      host_page_answers: { answers: true },
      host_page_close: null,
      hosts: {
        self: { ...recorded.backend.hosts.self, os: 'macos' },
        hosts: [
          down
            ? {
                id: 'box-host',
                name: 'build-box',
                state: 'reconnecting',
                quietSince: '2026-11-24T14:02:00Z',
                daemon: { os: 'linux' },
              }
            : {
                id: 'box-host',
                name: 'build-box',
                state: 'connected',
                rttMs: 38,
                transport: 'ssh_fallback',
                synced: true,
                daemon: { os: 'linux' },
              },
          {
            id: 'mini-host',
            name: 'mac-mini',
            state: 'connected',
            rttMs: 4,
            transport: 'iroh',
            irohPath: 'direct',
            synced: true,
            daemon: { os: 'macos', capabilities },
          },
        ],
        config: {
          defaultHost: '',
          hosts: [
            { name: 'build-box', workspace: '/home/sam/code', command: [] },
            { name: 'mac-mini', workspace: '/Users/sam/Code', command: [] },
          ],
        },
      },
    },
  };
}

/**
 * `where` with build-box as the cloud: a thread's menu continues it there, or brings one back,
 * and Start a project asks where the first thread runs. One thread was already carried: the one
 * it came from is closed and says where it goes on.
 */
function cloudScene(): Scene {
  const base = whereScene();
  const snapshot = base.commands.snapshot as StartupSnapshot;
  const batch = base.commands.rows as Batch;
  const config = { ...snapshot.config, cloud: { host: 'box-host' } };
  const attach = base.backend.attach as typeof recorded.backend.attach;
  const capabilities = [...attach.daemon.capabilities, 'thread_move', 'host_protection'];
  let token: Protection['token'] = 'missing';
  const protection = ({ host }: { host?: string } = {}): Protection => ({
    on: host === 'box-host',
    stuck: false,
    repositories: ['example/tidewatch'],
    pushToDefaultBranch: false,
    token,
  });
  const gone = snapshot.threads.find((thread) => thread.title === 'Fix formatDuration rounding')!;
  const next = snapshot.threads.find((thread) => thread.title === 'Triage the flaky checkout e2e')!;
  const carried = (thread: Thread): Thread =>
    thread.id === gone.id
      ? { ...thread, host: undefined, placement: 'retired' }
      : thread.id === next.id
        ? { ...thread, forkedFrom: { threadId: gone.id, eventSeq: 1, moved: true } }
        : thread;
  const preview = {
    repository: 'https://github.com/example/tidewatch',
    changed: 3,
    unpushed: 2,
    workers: 2,
    left: ['.env', 'certs/dev.pem'],
    leftCount: 2,
  };
  const linked = base.backend.hosts as { hosts: { daemon?: object }[] };
  return {
    ...base,
    about:
      'Run in cloud (open with &app=next), with build-box chosen as the cloud: a thread’s menu continues it there or brings it back, the dialog says what goes along, and a closed thread says where it goes on. Start a project asks where the first thread runs. Settings › Computers and phones: build-box protects its threads and waits for a GitHub token.',
    commands: {
      ...base.commands,
      snapshot: { ...snapshot, config, threads: snapshot.threads.map(carried) },
      rows: {
        ...batch,
        entries: batch.entries.map((entry) =>
          entry.row && [gone.id, next.id].includes(entry.key)
            ? { ...entry, row: { ...entry.row, body: carried(entry.row.body as Thread) } }
            : entry,
        ),
      },
      act: ({ action }: { action: { action: string } }) =>
        action.action === 'fork_to_host'
          ? new Promise((_, refuse) =>
              setTimeout(() => refuse(new Error('build-box has no room left on its disk')), 4000),
            )
          : null,
    },
    threads: Object.fromEntries(
      snapshot.threads.map((thread) => [
        thread.id,
        { ...base.threads[thread.id], carry_preview: () => preview },
      ]),
    ),
    backend: {
      ...base.backend,
      attach: { ...attach, daemon: { ...attach.daemon, capabilities } },
      host_protection: protection,
      host_protection_token: (asked: { host?: string; token: string }) => {
        if (!asked.token.startsWith('github_pat_'))
          throw new Error('GitHub doesn’t accept this token');
        token = 'saved';
        return protection(asked);
      },
      hosts: {
        ...linked,
        hosts: linked.hosts.map((link) => ({ ...link, daemon: { ...link.daemon, capabilities } })),
      },
    },
  };
}

/**
 * `cloud` with a cloud machine in build-box's place: fly-1 sleeps with one thread on it, fly-2
 * works, and one at Render failed to start. `connected` has a provider and no machine yet, so
 * the first one is still to be started; `none` has neither.
 */
function machinesScene(kind: 'none' | 'connected' | 'running'): Scene {
  const base = cloudScene();
  const snapshot = base.commands.snapshot as StartupSnapshot;
  const linked = base.backend.hosts as {
    self: object;
    hosts: { id: string }[];
    config: { defaultHost: string; hosts: { name: string }[] };
  };
  const running = kind === 'running';
  const mini = linked.hosts.filter((link) => link.id === 'mini-host');
  const { daemon } = linked.hosts[0] as { daemon?: object };
  return {
    ...base,
    about: {
      none: 'Cloud machines before any is connected (open with &app=next): Settings › Connectors takes a Fly or Render key and says Terminum can’t yet.',
      connected:
        'Fly Sprites connected and no machine yet (open with &app=next): Runs on, a thread’s menu and Settings offer to start one, which then becomes the cloud.',
      running:
        'Cloud machines (open with &app=next): fly-1 sleeps with a thread on it and wakes when the thread is opened, fly-2 works, and one at Render couldn’t start.',
    }[kind],
    settingsPage: kind === 'none' ? 'connectors' : undefined,
    commands: {
      ...base.commands,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, cloud: { host: running ? 'box-host' : '' } },
      },
    },
    backend: {
      ...base.backend,
      ...connectorsBackend('working'),
      ...machinesBackend(kind),
      hosts: {
        ...linked,
        hosts: running
          ? [
              { id: 'box-host', name: 'fly-1', state: 'reconnecting', daemon },
              {
                id: 'fly-2-host',
                name: 'fly-2',
                state: 'connected',
                rttMs: 71,
                synced: true,
                daemon,
              },
              ...mini,
            ]
          : mini,
        config: {
          ...linked.config,
          hosts: [
            ...(running ? [{ name: 'fly-1' }, { name: 'fly-2' }] : []),
            { name: 'mac-mini' },
          ].map((host) => ({ ...host, workspace: '', command: [] })),
        },
      },
    },
  };
}

/**
 * The busy week with threads in no project: three quick asks started outside any project stand
 * on their own under Threads, after the projects, and one the Chief started sits under it.
 */
function looseThreads(): Scene {
  const { threadReads, ...state } = looseScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
    LAB_CHIEF_HOME,
  );
  const chief = state.snapshot.threads.find((thread) => thread.id === CHIEF)!;
  const { page, needs } = chiefMorning(chief, state.snapshot.threads);
  const base = scene(
    'Threads in no project (open with &app=next): three quick asks started outside any project stand on their own under Threads, after the projects; one the Chief started sits under it. A thread’s header says No project and moves it into one.',
    {
      ...state,
      snapshot: { ...state.snapshot, needsHuman: needs },
      transcripts: { ...state.transcripts, [CHIEF]: page },
    },
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

/** Settings › Usage in the new app: two subscriptions' windows, a month of models across four projects. */
function usageScene(): Scene {
  const { threadReads, ...state } = crowdedScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
  );
  const base = scene(
    'Settings › Usage in the new app (open Settings, then Usage): ChatGPT runs out before its week resets, Claude Code lasts, and a month of six models across four projects.',
    {
      ...state,
      snapshot: {
        ...state.snapshot,
        config: {
          ...state.snapshot.config,
          providers: [...usageProviders, ...state.snapshot.config.providers],
        },
      },
    },
  );
  return {
    ...base,
    threads: {
      ...base.threads,
      ...threadReads,
      '': { ...base.threads[''], ...threadReads[''], analytics: usageAnalytics },
    },
  };
}

/** About eighty threads in four projects, run by a Chief of Staff. */
function crowded(): Scene {
  const { threadReads, ...state } = crowdedScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
  );
  const base = scene(
    'Lots of threads: four projects of work, all reporting to a Chief of Staff that runs them.',
    state,
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

/** An ML lab with every warp at work, which the lab keeps moving. */
function flight(): Scene {
  const { threadReads, backend, ...state } = flightScene(rows, snapshot, transcripts, reads);
  const base = scene(
    'A lab in flight: thirteen warps and 130 threads, some forty at work, launching, asking, failing and finishing by themselves. `__riverPilotLab.flight` stops, starts and bursts it.',
    { ...state, backend: { ...recorded.backend, ...backend } },
  );
  return {
    ...base,
    threads: {
      ...base.threads,
      ...threadReads,
      // Analytics for whatever window the page asks for.
      '': { ...base.threads[''], ...threadReads[''], analytics: flightAnalytics },
    },
    simulates: true,
  };
}

/** The Chief of Staff as home: open from the first icon, with three decisions in its morning. */
function chiefHome(): Scene {
  const { threadReads, ...state } = crowdedScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
  );
  const chief = state.snapshot.threads.find((thread) => thread.id === CHIEF)!;
  const { page, needs } = chiefMorning(chief, state.snapshot.threads);
  // The workers' own asks fill the rest of the Inbox: a question, an approval,
  // a pull request, an action, and their decisions.
  const workers = inboxItems(state.snapshot.threads, state.rows);
  const base = scene(
    'The Chief of Staff as home: the first icon opens it, its decisions in its conversation, and a full Inbox.',
    {
      ...state,
      rows: workers.rows,
      snapshot: { ...state.snapshot, needsHuman: [...needs, ...workers.needs] },
      transcripts: { ...state.transcripts, [CHIEF]: page },
    },
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

/** The Chief of Staff in its own warp, with a worker under it, among a team's warps. */
function chiefInWarp(): Scene {
  const { threadReads, ...state } = staffScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
  );
  const chief = state.snapshot.threads.find((thread) => thread.id === CHIEF)!;
  const { page, needs } = chiefMorning(chief, state.snapshot.threads);
  // Open on another Staff thread, so the first icon's dot shows what is new until the Chief of Staff opens.
  const beside = state.snapshot.threads.find(
    (thread) => thread.warp === chief.warp && thread.id !== CHIEF && thread.placement === 'active',
  );
  const base = scene(
    'A Chief of Staff in its Staff warp with a worker of its own: a standard row in its warp; the first icon has a dot for its new decisions until it opens.',
    {
      ...state,
      selected: beside?.id ?? CHIEF,
      snapshot: { ...state.snapshot, needsHuman: needs },
      transcripts: { ...state.transcripts, [CHIEF]: page },
    },
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

function chiefDecisions(delegate = true, lone?: string): Scene {
  const { threadReads, ...state } = staffScene(
    rows,
    snapshot,
    transcripts,
    recorded.threads as Record<string, Record<string, unknown>>,
  );
  const worker = (thread: Thread) =>
    thread.id === CHIEF && !delegate
      ? { ...thread, delegate: false, title: 'Release worker' }
      : thread;
  const threads = state.snapshot.threads.map(worker);
  const shown = {
    ...state.rows,
    entries: state.rows.entries.map((entry) =>
      entry.tbl === 'threads' && entry.row
        ? { ...entry, row: { ...entry.row, body: worker(entry.row.body as Thread) } }
        : entry,
    ) as typeof state.rows.entries,
  };
  const chief = threads.find((thread) => thread.id === CHIEF)!;
  const evening = chiefEvening(chief, threads);
  const open = (item: Item) => !lone || item.kind !== 'question' || item.state !== 'pending';
  const page = lone
    ? {
        ...evening.page,
        items: evening.page.items.filter((item) => open(item) || item.id === lone),
      }
    : evening.page;
  const needs = lone ? evening.needs.filter((need) => need.itemId === lone) : evening.needs;
  const base = scene(
    lone
      ? 'A thread with one open decision: it shows open over the message box, and the message box keeps the keyboard.'
      : delegate
        ? "A Chief of Staff's evening: its open decisions sit over the message box."
        : 'The same evening on a thread that does not act for the user: its decisions sit over the message box too.',
    {
      ...state,
      rows: shown,
      snapshot: { ...state.snapshot, threads, needsHuman: needs },
      transcripts: { ...state.transcripts, [CHIEF]: page },
    },
  );
  return { ...base, threads: { ...base.threads, ...threadReads } };
}

/**
 * A team pretraining a code model, in the four places the setup wizard's
 * pictures (`src/setup/`) are taken from: its warp, its week in History, its
 * Inbox, and its pull requests.
 */
function setupScenes() {
  const { threadReads, ...team } = modelTeam(rows, snapshot, transcripts, reads);
  const threads = team.snapshot.threads;
  const inboxed = modelInbox(threads, team.rows);
  const counted = { status_activity: modelStatus };
  const shown = (about: string, state: Parameters<typeof scene>[1]): Scene => {
    const base = scene(about, state);
    return { ...base, threads: { ...base.threads, ...threadReads } };
  };
  return {
    'setup-warp': shown(
      "For the setup wizard's pictures: a team pretraining a code model, its three warps mostly at work. No thread is open.",
      { ...team, selected: null, reads: counted },
    ),
    'setup-history': shown("For the setup wizard's pictures: that team's week in History.", {
      ...team,
      destination: 'history',
      reads: { ...counted, activity: modelHistory(threads) },
    }),
    'setup-inbox': shown(
      "For the setup wizard's pictures: that team's Inbox, with a question, an approval, a pull request and an action.",
      {
        ...team,
        rows: inboxed.rows,
        snapshot: { ...team.snapshot, needsHuman: inboxed.needs },
        destination: 'inbox',
        reads: counted,
      },
    ),
    'setup-prs': shown(
      "For the setup wizard's pictures: that team's pull requests, the first ready to merge with its checks passed.",
      { ...team, destination: 'prs', reads: { ...counted, pr_index: modelPrs(threads) } },
    ),
  };
}

/** A computer with nothing set up yet, as the new app's first run finds it. */
function firstRunScene(about: string, here: 'claude' | 'none'): Scene {
  return scene(about, {
    ...none,
    snapshot: {
      ...snapshot,
      config: { ...snapshot.config, providers: [], signIns: {}, defaultWorkspace: '' },
      threads: [],
      needsHuman: [],
      welcome: { threadId: null, dismissed: false },
    },
    commands: { compose_send: null },
    backend: {
      ...recorded.backend,
      ...firstRunLab(here),
      // A host that checks a provider by listing its models before it is saved.
      attach: {
        ...recorded.backend.attach,
        daemon: {
          ...recorded.backend.attach.daemon,
          capabilities: [...recorded.backend.attach.daemon.capabilities, 'check_provider'],
        },
      },
    },
  });
}

/**
 * Settings › Models or Connectors on a computer linked to a server (open with &app=next): a
 * picker above the providers sets up build-box's own, whose NEAR AI provider has no key yet,
 * and its connectors, none yet; mac-mini runs an older River Pilot and can't be chosen.
 */
function hostSettingsScene(page: 'models' | 'connectors'): Scene {
  let remote: Record<string, unknown>[] = [
    {
      id: 'nearai',
      name: 'NEAR AI',
      preset: 'nearai',
      api: 'chat',
      baseUrl: 'https://cloud-api.near.ai/v1',
      auth: 'bearer',
      credential: 'env:NEARAI_API_KEY',
    },
  ];
  const listing = () => ({ providers: remote, computer: 'build-box' });
  const local = connectorsBackend('working');
  const far = connectorsBackend('empty');
  const either =
    (method: string) =>
    (asked: Record<string, unknown> = {}) =>
      ((asked.host ? far : local)[method] as (asked: Record<string, unknown>) => unknown)(asked);
  const capabilities = [
    ...recorded.backend.attach.daemon.capabilities,
    'check_provider',
    'host_providers',
    'host_connectors',
  ];
  return scene(
    page === 'models'
      ? 'Providers on another computer (open with &app=next, Settings › Models): the picker sets up build-box, whose NEAR AI provider waits for a key; mac-mini needs an update first.'
      : 'Connectors on another computer (open with &app=next, Settings › Connectors): build-box has none yet, and a sign-in for it runs in this computer’s browser.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, providers: labProviders(snapshot.config.providers) },
      },
      selected: finishedFix,
      settingsPage: page === 'models' ? 'endpoints' : 'connectors',
      backend: {
        ...recorded.backend,
        attach: {
          ...recorded.backend.attach,
          daemon: { ...recorded.backend.attach.daemon, capabilities },
        },
        hosts: {
          self: { ...recorded.backend.hosts.self, os: 'macos' },
          hosts: [
            {
              id: 'box-host',
              name: 'build-box',
              state: 'connected',
              rttMs: 38,
              synced: true,
              daemon: { os: 'linux', capabilities },
            },
            {
              id: 'mini-host',
              name: 'mac-mini',
              state: 'connected',
              rttMs: 4,
              synced: true,
              daemon: { os: 'macos', capabilities: ['check_provider'] },
            },
          ],
          config: {
            defaultHost: '',
            hosts: [
              { name: 'build-box', workspace: '/home/sam/code', command: [] },
              { name: 'mac-mini', workspace: '/Users/sam/Code', command: [] },
            ],
          },
        },
        host_providers: listing,
        host_providers_save: (asked: { providers?: Record<string, unknown>[] }) => {
          remote = (asked.providers ?? []).map((provider) =>
            String(provider.credential).startsWith('token:')
              ? { ...provider, credential: 'token', tokenId: 'lab' }
              : provider,
          );
          return listing();
        },
        check_provider: (asked: { host?: string }) => ({
          models: asked.host
            ? [
                'deepseek-ai/DeepSeek-V3.1',
                'Qwen/Qwen3-Coder-480B-A35B-Instruct',
                'zai-org/GLM-4.6',
              ]
            : ['gpt-5.5'],
        }),
        ...Object.fromEntries(
          [
            'connectors',
            'connector_add',
            'connector_update',
            'connector_remove',
            'connector_sign_in',
            'connector_cancel',
            'connector_sign_out',
            'connector_reconnect',
          ].map((method) => [method, either(method)]),
        ),
      },
    },
  );
}

/** Settings over the sample project, with Phones answering as `phones.ts` says and its code as `offer`. */
function phonesScene(about: string, offer: PhoneOfferState, moving?: typeof movingStatus) {
  const config = moving
    ? {
        ...snapshot.config,
        connections: null,
        phones: movingStatus.setting,
        phonesMoving: movingStatus.setting?.address,
      }
    : { ...snapshot.config, connections: phonesConnections };
  return scene(about, {
    rows,
    snapshot: { ...snapshot, config },
    selected: finishedFix,
    settingsPage: 'phones',
    backend: {
      ...recorded.backend,
      ...phonesBackend(offer, moving),
    },
  });
}

/** The busy week, with pages agents made waiting in the Artifacts library. */
/** The populated project's Decisions, and the Chief answering why with one of them. */
/** The Chief's answer with links to work tools, a pull request, a thread and web pages. */
function linksScene(): Scene {
  const base = populated();
  const threads = (base.commands.snapshot as StartupSnapshot).threads;
  const chief = threads.find((thread) => thread.id === CHIEF)!;
  const other = threads.find((thread) => thread.title.startsWith('Investigate memory growth'));
  return {
    ...base,
    about:
      'Links in an answer, each with a card when the pointer rests on it: Basecamp, Linear, GitHub, a thread, a Markdown file, a web page, and ones that could not be read (open with &app=next).',
    transcripts: {
      ...base.transcripts,
      [CHIEF]: linksPage(chief, base.transcripts[CHIEF], other?.id),
    },
    commands: {
      ...base.commands,
      preview_document: {
        kind: 'text',
        document: { path: 'docs/alerts-plan.md', content: labPlan, hash: 'plan' },
      },
    },
    backend: { ...base.backend, link_preview: labLinkPreview },
  };
}

function decisionsScene(): Scene {
  const base = populated();
  const startupSnapshot = base.commands.snapshot as StartupSnapshot;
  const chief = startupSnapshot.threads.find((thread) => thread.id === CHIEF)!;
  const lab = decisionsLab(startupSnapshot.threads, chief, base.transcripts[CHIEF]);
  return {
    ...base,
    about:
      'Decisions in the new app: the sample project’s Decisions tab (workers’, the Chief’s and yours, one that can be undone), and the Chief answering why with a decision card.',
    // Undo asks the deciding thread in its conversation.
    commands: { ...base.commands, compose_send: null },
    transcripts: { ...base.transcripts, [CHIEF]: lab.page },
    threads: { ...base.threads, '': { ...base.threads[''], decisions: lab.answer } },
  };
}

/** A morning's decisions, as the Chief of Staff puts them on Needs you. */
function morningNeeds(chief: Thread): NeedsHuman[] {
  const ask = (
    id: string,
    question: string,
    options: string[],
    context: string,
    blockedOn: string,
  ): NeedsHuman => {
    const at = new Date().toISOString();
    return {
      id: `decision:${chief.id}:${question}`,
      kind: 'decision',
      declaredKind: 'decision',
      dismissed: false,
      version: id,
      title: question,
      url: `thread:${chief.id}`,
      threadId: chief.id,
      threadTitle: chief.title,
      since: at,
      itemId: id,
      question: {
        id,
        threadId: chief.id,
        kind: 'question',
        state: 'pending',
        text: question,
        at,
        request: { id, question: true, blocking: false, questions: [{ id, question, options }] },
      },
      context,
      blockedOn,
      recommendation: options[0],
    };
  };
  return [
    ask(
      'morning-payouts',
      'How should we close the November payout gap?',
      ['Ask Ana and Legal', 'Hold payouts'],
      'The card partner paid out less than it owes for November. We can cover it now and claim it back, or hold payouts until the partner settles, and nobody has confirmed which one the contract allows.\n\nI’d ask today, leaning towards covering it: payouts go out on Friday, and holding them would reach every customer.',
      'Friday’s payouts wait for this.',
    ),
    ask(
      'morning-sign-in',
      'Can sign-in with a code be merged?',
      ['Merge it', 'Not yet'],
      'People on a TV can now sign in by typing a short code on their phone. Every check passes, and a second agent’s one finding is fixed.\n\nI’d merge it, because it stays off for everyone until you turn it on.',
      'The release waits for this.',
    ),
  ];
}

/** The busy week with Daily written: today's page by you and the sample threads, the day before, and an item's page. */
function dailyScene(): Scene {
  const base = populated();
  const startupSnapshot = base.commands.snapshot as StartupSnapshot;
  const lab = dailyLab(startupSnapshot.threads, { inbox: 'written' });
  const chief = startupSnapshot.threads.find((thread) => thread.id === CHIEF)!;
  return {
    ...base,
    about:
      'Daily in the new app: the morning’s decisions in Needs you, the plan the Chief wrote at the top, today’s page written by you and the sample threads (one ticked, one unread with a page of results, one carried over), and the day before.',
    backend: { ...base.backend, ...lab.backend },
    commands: {
      ...base.commands,
      snapshot: {
        ...startupSnapshot,
        needsHuman: [...morningNeeds(chief), ...(startupSnapshot.needsHuman ?? [])],
      },
      act: lab.act,
    },
  };
}

/** Needs you with only pull requests waiting, each told on its card. */
function needsPullsScene(): Scene {
  const base = populated();
  const snapshot = base.commands.snapshot as StartupSnapshot;
  const owner =
    snapshot.threads.find((thread) => !thread.delegate && !thread.parent) ?? snapshot.threads[0];
  return {
    ...base,
    about:
      'Pull requests in Needs you (open with &app=next): one with a rundown written from its description, one that leads with the description itself, one its thread explained, and one that came with no description.',
    destination: 'inbox',
    threads: { ...base.threads, '': { ...base.threads[''], ...pullReads } },
    commands: { ...base.commands, snapshot: { ...snapshot, needsHuman: pullNeeds(owner) } },
  };
}

/** Daily at seven: the Chief has put the morning’s inbox at the top and is still reading for it. */
function dailyInboxWritingScene(): Scene {
  const base = populated();
  const snapshot = base.commands.snapshot as StartupSnapshot;
  const threads = snapshot.threads.map((thread) =>
    thread.delegate ? { ...thread, status: 'running' as const } : thread,
  );
  const lab = dailyLab(threads, { inbox: 'writing' });
  const rows = base.commands.rows as Batch;
  const chief = threads.find((thread) => thread.delegate)?.id;
  return {
    ...base,
    about:
      'Daily while the Chief writes the morning’s inbox: the inbox at the top of today, with a line saying it is reading your threads and connectors.',
    backend: { ...base.backend, ...lab.backend },
    commands: {
      ...base.commands,
      snapshot: { ...snapshot, threads },
      rows: {
        ...rows,
        entries: rows.entries.map((entry) =>
          entry.key === chief && entry.row
            ? {
                ...entry,
                row: { ...entry.row, body: { ...(entry.row.body as object), status: 'running' } },
              }
            : entry,
        ),
      },
      act: lab.act,
    },
  };
}

/**
 * The busy week with Memory on: what you said and what the sample threads
 * learned, filed into folders, one proposal waiting in Needs you, one memory
 * retired by the memory agent overnight, and the timeline of who changed what.
 */
function memoryScene(): Scene {
  const base = populated();
  const startupSnapshot = base.commands.snapshot as StartupSnapshot;
  let lab: ReturnType<typeof memoryLab> | undefined = undefined;
  const asks = (): NeedsHuman[] => {
    const note = lab?.notes().find((each) => each.id === lab?.proposal.id);
    const from = startupSnapshot.threads.find((thread) => thread.id === note?.author.thread);
    return note?.status === 'candidate' && from
      ? [
          {
            id: `memory:${note.id}`,
            kind: 'decision',
            declaredKind: 'action',
            dismissed: false,
            version: note.id,
            title: `Confirm proposed memory ${note.id}`,
            url: `thread:${from.id}`,
            threadId: from.id,
            threadTitle: from.title,
            memory: note.id,
            since: note.recordedAt,
          },
        ]
      : [];
  };
  const others = startupSnapshot.needsHuman ?? [];
  lab = memoryLab(startupSnapshot.threads, () => {
    void emit('river-pilot-memory', null);
    // Deciding a proposal settles its card, as the daemon does.
    void emit('river-pilot-needs-human', [...asks(), ...others]);
  });
  return {
    ...base,
    about:
      'Memory in the new app: what you said and what the sample threads learned, in folders, by project and as a timeline, with a proposal waiting in Needs you.',
    commands: {
      ...base.commands,
      snapshot: {
        ...startupSnapshot,
        needsHuman: [...asks(), ...others],
        config: {
          ...startupSnapshot.config,
          memory: {
            ...startupSnapshot.config.memory!,
            enabled: true,
            inference: { enabled: true },
          },
        },
      },
      act: lab.act,
    },
  };
}

function artifactsScene(): Scene {
  const base = populated();
  const owners = [stationWork, finishedFix].filter((id): id is string => Boolean(id));
  const artifacts = labArtifacts(owners);
  const reads = artifactReads(artifacts);
  const versions = artifactVersionReads(artifacts);
  const comments = artifactCommentReads(artifacts);
  const data = artifactDataReads();
  const startupSnapshot = base.commands.snapshot as StartupSnapshot;
  // The station thread ends by making its page, so its conversation shows the artifact's card.
  const made = artifacts.find((artifact) => artifact.threadId === stationWork && artifact.html);
  const station = stationWork ? base.transcripts[stationWork] : undefined;
  const transcripts =
    made && station && stationWork
      ? {
          ...base.transcripts,
          [stationWork]: {
            ...station,
            items: [
              ...station.items,
              {
                id: 'lab-made-artifact',
                threadId: stationWork,
                kind: 'tool',
                text: '',
                state: 'complete',
                tool: {
                  name: 'create_brief',
                  arguments: { title: made.title },
                  output: JSON.stringify({ id: made.id, title: made.title, summary: made.summary }),
                },
                at: made.at,
              },
              {
                id: 'lab-made-artifact-answer',
                threadId: stationWork,
                kind: 'assistant',
                text: 'The failures are easier to see than to read, so they are on one page now. Most come from two services; the page lists them first.',
                state: 'complete',
                at: made.at,
              },
            ] as Item[],
          },
        }
      : base.transcripts;
  return {
    ...base,
    transcripts,
    about:
      'The busy week with pages and notes agents made, open in the Artifacts library beside the chat, some with comments.',
    runs: 'open_briefs',
    // The daemon saves HTML artifacts, so an earlier page can be restored.
    backend: {
      ...base.backend,
      // Signed in with Claude, so the library can import from claude.ai.
      ...claudeAccountLab(startupSnapshot.config, {
        signedIn: true,
        email: 'sam@example.com',
        plan: 'Max',
      }),
      attach: {
        ...recorded.backend.attach,
        daemon: {
          ...recorded.backend.attach.daemon,
          capabilities: [...recorded.backend.attach.daemon.capabilities, 'rich_html_briefs'],
        },
      },
    },
    commands: {
      ...base.commands,
      snapshot: {
        ...startupSnapshot,
        config: { ...startupSnapshot.config, briefs: { richHtml: true } },
      },
      // Comments sent to an agent go out as a message.
      compose_send: null,
    },
    threads: {
      ...base.threads,
      '': { ...base.threads[''], ...reads },
      ...Object.fromEntries(
        owners.map((id) => [
          id,
          {
            ...base.threads[id],
            ...versions,
            ...comments,
            ...data,
            ...artifactModelAnswers,
            set_brief_state: reads.set_brief_state,
          },
        ]),
      ),
    },
  };
}

/**
 * The busy week, where the finished fix ends by writing a plan and asking for Build: the new
 * app's plan card says where the plan stands and builds it. Build starts the thread on it.
 */
function planBuildScene(): Scene {
  const base = artifactsScene();
  const owner = finishedFix;
  const transcript = owner ? base.transcripts[owner] : undefined;
  if (!owner || !transcript) return base;
  const plan: Artifact = {
    id: 'lab-plan-build',
    threadId: owner,
    kind: 'plan',
    state: 'active',
    title: 'Repository alert costs',
    summary: 'Three research threads: two in parallel, then one that puts their findings together.',
    text: '## Threads\n\n| Thread | Responsibility |\n|---|---|\n| Alert sources | Hosted models, limits and existing alert integrations |\n| Cloud pricing | AWS, GCP, Hetzner and alternatives |\n| Calculator | Findings, a cost simulator and recommendations |',
    revision: 1,
    at: '2026-12-19T18:59:00Z',
  };
  const shared = base.threads[''] as Record<string, unknown>;
  const summary = (): PlanSummary => {
    const listed: Partial<Artifact> = { ...plan };
    delete listed.text;
    return listed as PlanSummary;
  };
  const items = [
    ...transcript.items,
    {
      id: 'lab-made-plan',
      threadId: owner,
      kind: 'tool',
      text: '',
      state: 'complete',
      tool: {
        name: 'create_plan',
        arguments: { name: plan.title },
        output: JSON.stringify({ id: plan.id, title: plan.title, summary: plan.summary }),
      },
      at: plan.at,
    },
    {
      id: 'lab-made-plan-answer',
      threadId: owner,
      kind: 'assistant',
      text: `I've planned three research threads. The first two run in parallel; the third puts their findings into one page.\n\nClick **Build** to launch them.`,
      state: 'complete',
      at: plan.at,
    },
  ] as Item[];
  return {
    ...base,
    about: 'A thread that wrote a plan and asks for Build: its card in the conversation builds it.',
    selected: owner,
    transcripts: { ...base.transcripts, [owner]: { ...transcript, items } },
    threads: {
      ...base.threads,
      '': {
        ...shared,
        plans: (asked: Record<string, unknown>) => {
          const listed = replay(shared.plans, asked) as { plans: PlanSummary[] };
          return { plans: [...listed.plans, summary()] };
        },
        plan: (asked: { id?: string }) =>
          asked.id === plan.id ? plan : replay(shared.plan, asked),
      },
      [owner]: {
        ...base.threads[owner],
        plan: () => plan,
        // Build starts the owner on this revision, as a daemon records it.
        build_plan: ({ revision }: { revision?: number }) => {
          if (revision !== plan.revision) return { __error: 'The plan changed since; try again' };
          plan.builtRevision = plan.revision;
          plan.buildRequest = 'lab-build';
          return {};
        },
      },
    },
  };
}

/** A scene's answer: worked out from what was asked when it is a function. */
function replay(answer: unknown, asked: unknown): unknown {
  return typeof answer === 'function' ? (answer as (a: unknown) => unknown)(asked) : answer;
}

export const scenes = {
  threads: opened,
  turn: scene(
    'A finished thread of edits and commands: the work summary, command cards, diffs and the concluding reply.',
    { rows, snapshot, selected: stationWork },
  ),
  states: scene(
    'One thread per sidebar state: the six shapes, and what each row says beside its title.',
    stateScene(rows, snapshot),
  ),
  populated: populated(),
  loose: looseThreads(),
  where: whereScene(),
  'where-down': whereScene(true),
  cloud: cloudScene(),
  machines: machinesScene('running'),
  'machines-connected': machinesScene('connected'),
  'machines-none': machinesScene('none'),
  schedules: schedulesScene(),
  'schedules-down': schedulesScene(true),
  'schedules-empty': {
    ...populated(),
    about: 'The Chief’s Schedules tab before anything is scheduled (open with &app=next).',
  },
  artifacts: artifactsScene(),
  'plan-build': planBuildScene(),
  daily: dailyScene(),
  'daily-inbox-writing': dailyInboxWritingScene(),
  memory: memoryScene(),
  decisions: decisionsScene(),
  links: linksScene(),
  crowded: crowded(),
  usage: usageScene(),
  flight: flight(),
  'chief-hint': { ...opened, about: 'The first invitation to set up a Chief of Staff.' },
  chief: chiefHome(),
  'chief-warp': chiefInWarp(),
  'chief-decisions': chiefDecisions(),
  'thread-decisions': chiefDecisions(false),
  'thread-decision': chiefDecisions(false, 'eve-repeats'),
  ...setupScenes(),
  settings: {
    ...opened,
    about: 'General settings over the sample project.',
    settingsPage: 'general',
  },
  'settings-agent': {
    ...opened,
    about: 'Agent settings, model defaults and reviewer.',
    settingsPage: 'agent',
  },
  'settings-sharing': {
    ...opened,
    about: 'Sharing providers and default audience.',
    settingsPage: 'sharing',
  },
  'settings-privacy': scene('Privacy and local history, in a build that updates itself.', {
    rows,
    snapshot: {
      ...snapshot,
      config: { ...snapshot.config, updates: { automatic: true } },
    },
    selected: finishedFix,
    settingsPage: 'privacy',
    commands: { update_status: signedBuild(false) },
  }),
  'settings-keys': { ...opened, about: 'Keyboard shortcuts and bindings.', settingsPage: 'keys' },
  'settings-about': {
    ...opened,
    about: 'About this build, updates and licenses.',
    settingsPage: 'about',
  },
  connectors: scene(
    'Settings → Connectors: Linear and GitHub connected, Notion waiting for a sign-in, and the rest to add. Connectors is the fifth page.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      settingsPage: 'connectors',
      backend: { ...recorded.backend, ...connectorsBackend('working') },
    },
  ),
  providers: (() => {
    const lab = providersLab(recorded.backend.models as unknown as ModelList);
    return scene(
      'Settings › Models in the new app: an Example account signed in, three key providers, Ollama not running, and the rest to add. A key under 20 characters is refused; a new sign-in finishes in 3 seconds.',
      {
        rows,
        snapshot: {
          ...snapshot,
          config: {
            ...snapshot.config,
            providers: labProviders(snapshot.config.providers),
            signIns: { example: exampleSignIn },
          },
        },
        selected: finishedFix,
        settingsPage: 'endpoints',
        commands: lab.commands,
        backend: {
          ...recorded.backend,
          ...lab.backend,
          // A host that checks a provider by listing its models before it is saved.
          attach: {
            ...recorded.backend.attach,
            daemon: {
              ...recorded.backend.attach.daemon,
              capabilities: [...recorded.backend.attach.daemon.capabilities, 'check_provider'],
            },
          },
          provider_presets: [examplePreset, ...recorded.backend.provider_presets],
        },
      },
    );
  })(),
  'connector-calls': scene(
    'A thread reads a Linear issue through its connector, then files a follow-up, its calls named as a Claude Code thread names them: how connector calls read in the trace.',
    stationWaits([
      ...station,
      ...connectorTurn(stationWork ?? '', station.at(-1)?.at ?? '2026-11-17T08:00:00.000Z'),
    ]),
  ),
  'host-settings': hostSettingsScene('models'),
  'host-connectors': hostSettingsScene('connectors'),
  'connectors-empty': scene(
    'Settings → Connectors before any is added: what they are for, and every one to add.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      settingsPage: 'connectors',
      backend: { ...recorded.backend, ...connectorsBackend('empty') },
    },
  ),
  phones: phonesScene(
    'Settings → Phones on a computer the update moved to Iroh: the once-only notice, public relays, and two phones, one direct and one relayed.',
    { state: 'open', expiresAt: Date.now() + 10 * 60_000, remaining: 600 },
  ),
  'phones-button': scene(
    'The title bar’s phone button, with one phone connected: click it for the popover that allows, pairs and lists phones.',
    {
      rows,
      snapshot: { ...snapshot, config: { ...snapshot.config, connections: phonesConnections } },
      selected: finishedFix,
      backend: { ...recorded.backend, ...phonesBackend(waitingPhone) },
    },
  ),
  'phones-button-off': scene(
    'The title bar’s phone button before a phone is paired: its popover says what phones are for, and offers the iPhone app.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, connections: { ...phonesConnections, phones: false } },
      },
      selected: finishedFix,
      backend: {
        ...recorded.backend,
        ...phonesBackend(
          { state: 'closed' },
          { ...phonesStatus, connections: null, endpoint: { state: 'off' }, phones: [] },
        ),
        // A preset that says where the iPhone app is.
        provider_presets: recorded.backend.provider_presets.map((preset, index) =>
          index
            ? preset
            : {
                ...preset,
                iosAppUrl: 'https://example.com/ios',
                icon: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 6.5ZM3 17.5A2.5 2.5 0 0 1 5.5 15h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 17.5Z',
                offer: {
                  badge: '',
                  title: '',
                  text: '',
                  ground: ['#0a1433', '#183584', '#1f4196'],
                },
              },
        ),
      },
    },
  ),
  'phones-allow': phonesScene(
    'Phones, with a phone waiting for Allow once Pair a phone is clicked: its name, its model and its six digits.',
    waitingPhone,
  ),
  'phones-moving': phonesScene(
    'Phones while the move from wss:// waits for its name to resolve: only the switch, where older apps connect, and the paired phone.',
    { state: 'closed' },
    movingStatus,
  ),
  'phones-move-now': phonesScene(
    'Phones while the move from wss:// waits for a name that is gone: where phones connect now, chosen on the click.',
    { state: 'closed' },
    goneStatus,
  ),
  'phones-leaked': phonesScene(
    'Phones, with a code two phones presented, once Pair a phone is clicked: both refused, and the code may have been seen.',
    { state: 'leaked' },
  ),
  question: scene(
    "A thread waits on two questions, open in the composer's place.",
    stationWaits(unanswered),
  ),
  approval: scene(
    'A thread waits on three approvals: a command, then an edit, then another tool.',
    stationWaits([...station, ...approvals]),
  ),
  destinations: scene('The Inbox, with two things waiting. The sidebar opens the other three.', {
    rows,
    snapshot: { ...snapshot, needsHuman: inboxNeeds(snapshot.threads) },
    selected: finishedFix,
    destination: 'inbox',
  }),
  update: scene(
    "A build staged while two turns run: the status bar's Update client. Clicking it waits for the turns, with Restart now and × to cancel.",
    {
      ...withThreads([{}, {}, { status: 'running' }, { status: 'running' }]),
      selected: finishedFix,
      // Under the drain the turns keep running, so the restart waits for them.
      commands: {
        update_status: signedBuild(true),
        restart_drain: 2,
        restart_turns: 2,
        release_restart: null,
        install_update: null,
      },
    },
  ),
  'update-restart-failed': scene(
    'A build staged whose restart cannot drain the daemon: clicking Update client says Restart failed, with Retry and ×.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      commands: {
        update_status: signedBuild(true),
        restart_drain: { __error: 'river-pilot-daemon cannot hold new turns for a restart' },
        release_restart: null,
      },
    },
  ),
  'update-check-failed': scene(
    'No build staged and the last background check failed: the status bar says Update failed, which opens the update dialog with Retry; × hides it.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      commands: {
        update_status: {
          ...signedBuild(false),
          error:
            'Reading the main channel failed: gh api repos/riverai-org/river-pilot/releases/tags/main: error connecting to api.github.com',
          failed: 'check',
        },
        check_update: { __error: 'Checking for updates did not finish within 20 minutes' },
      },
    },
  ),
  'update-behind': scene(
    'A main build with the release channel selected, whose build is older: Check for updates says so and offers to go back.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      commands: {
        update_status: {
          ...signedBuild(false),
          channel: 'release',
          behind: { buildId: '261120-5afec96b' },
        },
        go_back_update: {
          ...signedBuild(false),
          channel: 'release',
          available: { buildId: '261120-5afec96b', channel: 'release', notes: null, back: true },
          phase: 'ready',
        },
      },
    },
  ),
  'update-failed': scene(
    'A staged build whose restart fails: Restart, and the prompt says why and offers Retry.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      commands: {
        update_status: signedBuild(true),
        restart_drain: 0,
        release_restart: null,
        install_update: {
          __error:
            'river-pilot-installer did not take over the restart within 150s; details in ~/.local/state/river-pilot/installer-ai.river.pilot/installer.log',
        },
      },
    },
  ),
  'find-in-chat': {
    ...opened,
    about: 'Find text in a finished conversation. Try “rounding”.',
    runs: 'find_in_chat',
  },
  'quick-open': {
    ...opened,
    about: 'Find a file in the sample project by name.',
    commands: { ...opened.commands, ...sampleFiles() },
    runs: 'quick_open',
  },
  'model-menu': {
    ...opened,
    about: 'Pick a model and adjust reasoning effort.',
    runs: 'model_palette',
  },
  plan: documentScene('plan'),
  brief: documentScene('brief'),
  'empty-inbox': emptyPage('inbox', 'Inbox with no open decisions or approvals.'),
  'empty-history': emptyPage('history', 'History before the first recorded outcome.'),
  'empty-prs': emptyPage('prs', 'Pull requests before any are attached.'),
  'thread-menu': scene(
    'Threads to right-click: one persists, one sleeps, one is held in the backlog. The menu bar needs the app.',
    {
      ...withThreads([
        { persistent: { tickSecs: 3600 } },
        {},
        { sleep: { until: '2026-11-18T09:00:00.000Z', reminder: '', pending: false } },
        { placement: 'backlog', hold: 'Waiting for the release' },
      ]),
      selected: finishedFix,
    },
  ),
  inbox: scene('The Inbox with one of each kind: answer the question or the approval in place.', {
    rows: inbox.rows,
    snapshot: { ...snapshot, needsHuman: inbox.needs },
    selected: finishedFix,
    destination: 'inbox',
  }),
  overview: scene('The Overview: totals, every thread in a table, hosts and live history.', {
    ...working,
    destination: 'overview',
  }),
  'pull-requests': scene('Pull requests grouped by what happens next, one of them selected.', {
    ...working,
    destination: 'prs',
  }),
  mirrored: scene('The panes in the opposite order, with two things waiting in the Inbox.', {
    rows,
    snapshot: {
      ...snapshot,
      config: { ...snapshot.config, layout: { ...snapshot.config.layout, mirror: true } },
      needsHuman: inboxNeeds(snapshot.threads),
    },
    selected: finishedFix,
  }),
  exit: scene(
    'A test run that exited non-zero, marked on its row and in the summary, and a search that found nothing, unmarked.',
    {
      rows,
      snapshot,
      selected: exits.threadId,
      transcripts: { [exits.threadId]: exits as unknown as TranscriptPage },
    },
  ),
  changes: changesScene(),
  'linked-hosts': scene(
    'Settings with two linked hosts: this computer signed one in to its Example sign-in, and could not sign the other in.',
    {
      rows,
      snapshot,
      selected: finishedFix,
      settingsPage: 'hosts',
      backend: {
        ...recorded.backend,
        ssh_hosts: { hosts: [] },
        hosts: {
          self: recorded.backend.hosts.self,
          hosts: [
            { id: 'vm-host', name: 'vm-1', state: 'connected', rttMs: 38, synced: true },
            { id: 'desk-host', name: 'desk', state: 'connected', rttMs: 12, synced: true },
          ],
          config: {
            defaultHost: '',
            hosts: [
              { name: 'vm-1', workspace: '/home/sam/code', command: [] },
              { name: 'desk', workspace: '', command: [] },
            ],
          },
        },
        linked_sign_ins: {
          hosts: {
            'vm-host': {
              example: {
                label: 'Example',
                given: { kind: 'signed_in', at: '2026-11-25T00:00:00Z' },
              },
            },
            'desk-host': {
              example: {
                label: 'Example',
                given: {
                  kind: 'failed',
                  detail: 'Example refused to sign in another computer: the account is blocked',
                  at: '2026-11-25T00:00:00Z',
                },
              },
            },
          },
        },
      },
    },
  ),
  computers: scene(
    'Settings › Computers and phones in the new app: a default computer over Iroh, one on SSH because Iroh failed, one offline, one that needs River Pilot updated, one that linked in, and one allowed to reach this one. Adding a computer checks it, finds River Pilot missing, and installs it; one named build-box already runs it.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, hostAccess: { hosts: { 'mini-host': 'allow' } } },
      },
      selected: finishedFix,
      settingsPage: 'hosts',
      backend: {
        ...recorded.backend,
        ssh_hosts: { hosts: ['build-box', 'gpu-1', 'sam@studio.local'] },
        hosts: {
          self: { ...recorded.backend.hosts.self, irohEndpoint: 'a1b2c3d4e5f6' },
          hosts: [
            {
              id: 'mini-host',
              name: 'mac-mini',
              state: 'connected',
              rttMs: 9,
              transport: 'iroh',
              irohPath: 'direct',
              synced: true,
            },
            {
              id: 'vm-host',
              name: 'vm-1',
              state: 'connected',
              rttMs: 41,
              transport: 'ssh_fallback',
              irohError: 'no route to the relay',
              synced: true,
            },
            {
              id: 'desk-host',
              name: 'desk',
              state: 'reconnecting',
              quietSince: '2026-11-24T18:00:00Z',
              error: 'ssh: connect to host desk port 22: Operation timed out',
            },
            {
              name: 'old-server',
              state: 'incompatible',
              needsUpdate: true,
              error: 'old-server runs River Pilot 251102, which cannot link to this one',
            },
            {
              id: 'laptop-host',
              name: 'sams-laptop',
              state: 'connected',
              rttMs: 22,
              inbound: true,
              synced: true,
            },
          ],
          config: {
            defaultHost: 'mac-mini',
            hosts: [
              { name: 'mac-mini', workspace: '/Users/sam/Code', command: [] },
              { name: 'vm-1', workspace: '/home/sam/code', command: [] },
              { name: 'desk', workspace: '', command: [] },
              { name: 'old-server', workspace: '', command: [] },
            ],
          },
          irohHosts: {
            endpoint: 'a1b2c3d4e5f6',
            sshPort: 22,
            allow: [
              {
                endpoint: 'f6e5d4c3b2a1f6e5',
                name: 'sams-laptop',
                addedAt: '2026-11-20T10:00:00Z',
              },
            ],
            linked: ['f6e5d4c3b2a1f6e5'],
            dial: [
              { host: 'mac-mini', endpoint: '0a0b0c0d', relays: [], addrs: [], fallbackSsh: true },
            ],
          },
        },
        host_check: ({ host }: { host: string }) =>
          host === 'build-box'
            ? { riverPilot: 'current', platform: 'linux-x86_64', build: '261124-3f9c2a1e' }
            : {
                riverPilot: 'missing',
                platform: 'linux-x86_64',
                build: '261124-3f9c2a1e',
                steps: [
                  {
                    label: `Check ${host}`,
                    state: 'done',
                    summary: `${host}: Linux x86_64, no River Pilot`,
                    millis: 1840,
                  },
                ],
              },
        host_install: ({ host }: { host: string }) => ({
          steps: [
            { label: 'Check', state: 'done', summary: `${host}: Linux x86_64`, millis: 1200 },
            { label: 'Upload', state: 'done', summary: 'Uploaded 24.8 MiB', millis: 6400 },
            {
              label: 'Start',
              state: 'done',
              summary: 'Started river-pilot-daemon as a service',
              millis: 2100,
            },
          ],
        }),
        host_install_cancel: null,
        add_host: null,
        set_default_host: null,
        reconnect_host: null,
        remove_host: null,
        host_iroh_reach: null,
        host_iroh_disable: null,
        host_iroh_disallow: null,
      },
    },
  ),
  'signed-in-by-host': scene(
    'Settings on a host another computer signed in to its Example sign-in, which says which.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: {
          ...snapshot.config,
          providers: [
            {
              id: 'example',
              name: 'Example',
              api: 'responses',
              baseUrl: 'https://models.example.com/v1',
              auth: 'bearer',
              credential: 'session:example',
            },
            ...snapshot.config.providers,
          ],
          signIns: {
            example: {
              name: 'Example',
              issuer: 'https://auth.example.com',
              clientId: 'river-pilot',
            },
          },
        },
      },
      selected: finishedFix,
      settingsPage: 'endpoints',
      commands: {
        sign_in_status: {
          signedIn: true,
          ready: true,
          requiresReauth: false,
          email: null,
          plan: null,
          pending: false,
          error: null,
          codeSignIn: false,
          awaitingCode: false,
          signedInBy: 'MacBook Pro',
        },
      },
    },
  ),
  themes: scene(
    "Settings with the user's own themes: two that load, one of them faint, and two files that are not themes. Add &palette=user:dusk.json to wear one.",
    {
      rows,
      snapshot,
      selected: finishedFix,
      settingsPage: 'appearance',
      commands: { user_themes: userThemes },
    },
  ),
  'approval-thread': scene(
    'An approval says which setting asks and offers to allow it for the thread, which already edits files without asking.',
    {
      ...stationWaits([
        ...station,
        ...approvals.map((item) => ({
          ...item,
          request: { ...item.request!, reason: reasons[item.id] },
        })),
      ]),
      ...stationAllows(['edits']),
      backend: grantingDaemon,
    },
  ),
  'first-run': scene(
    'A new install, before a working folder is chosen, with Claude Code and Codex sessions to bring in.',
    {
      ...none,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, defaultWorkspace: '' },
        threads: [],
        welcome: { threadId: null, dismissed: false },
      },
      // Clone a repository: a moment of Git, then the folder it landed in, or Git's own reason.
      commands: {
        clone_repository: ({ repository }: { repository: string }) =>
          new Promise((resolve, reject) =>
            setTimeout(() => {
              const name = repository
                .replace(/\.git$/, '')
                .split(/[/:]/)
                .pop();
              if (name === 'missing') reject(new Error("Repository 'missing' not found"));
              else resolve(`/Users/you/Projects/${name}`);
            }, 1500),
          ),
      },
    },
  ),
  // The new app's first run (`app=next`): its guided steps, then the Chief started with the first
  // message. `guide-bare` has nothing ready on the computer.
  guide: firstRunScene(
    'The new app on a new computer: its guided first run, with Claude Code ready here and Claude Code and Codex sessions to bring over.',
    'claude',
  ),
  'guide-bare': firstRunScene(
    'The new app on a new computer with nothing ready on it: no provider, nothing running here.',
    'none',
  ),
  connect: scene('Setup after the folder is chosen: the wizard goes on in the same frame.', {
    ...none,
    snapshot: { ...snapshot, threads: [], welcome: { threadId: null, dismissed: false } },
  }),
  'setup-artifacts': scene(
    "Setup's optional Artifacts step: Sign in with Claude, only so Claude Code publishes artifacts to claude.ai. Back from Connect reaches it; any code but `wrong` signs in.",
    {
      ...none,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, claudeArtifacts: { publish: false } },
        threads: [],
        welcome: { threadId: null, dismissed: false },
      },
    },
  ),
  'claude-artifacts': (() => {
    const config = {
      ...snapshot.config,
      briefs: { richHtml: true },
      claudeArtifacts: { publish: true },
    };
    return scene(
      'Settings with Claude Code signed in and publishing artifacts to claude.ai: its Artifacts group, on the page with Sidebar and HTML previews.',
      {
        rows,
        selected: finishedFix,
        settingsPage: 'agent',
        snapshot: { ...snapshot, config },
        backend: {
          ...recorded.backend,
          ...claudeAccountLab(config, {
            signedIn: true,
            email: 'sam@example.com',
            plan: 'Max',
          }),
        },
      },
    );
  })(),
  'connect-choice': scene(
    "Setup's Connect step with nothing set up: a first-run sign-in beside your own providers, and no provider that answers.",
    {
      ...none,
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, providers: [], signIns: {} },
        threads: [],
        welcome: { threadId: null, dismissed: false },
      },
      backend: {
        ...recorded.backend,
        welcome_connectivity: {
          __error: 'No provider is ready. default: No model provider is configured',
        },
        provider_presets: [
          {
            id: 'example',
            name: 'Example',
            description:
              'The models Example serves, with your Example account. Signing in is optional.',
            connect: 'sign-in',
            signIn: 'example',
            firstRun: true,
            offer: {
              badge: 'Launch offer',
              title: 'Free tokens',
              text: 'Sign in with an Example account and use its models at no cost. Limits apply.',
              ground: ['#0a1433', '#183584', '#1f4196'],
              mark: ['#ffffff', '#f0f4ff', '#e3ebff'],
              headline: ['Free tokens'],
              tagline: 'Use the latest open models',
              models: [
                { name: 'Model One', free: true },
                { name: 'Model Two' },
                { name: 'Model Three' },
              ],
            },
            // A neutral mark of the lab's own, two rounded bars, for the offer's pattern.
            icon: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 6.5ZM3 17.5A2.5 2.5 0 0 1 5.5 15h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 17.5Z',
            default: true,
            order: 5,
            oauth: { name: 'Example', issuer: 'https://auth.example.com', clientId: 'river-pilot' },
            providers: [
              {
                id: 'example',
                name: 'Example',
                api: 'responses',
                baseUrl: 'https://models.example.com/v1',
                auth: 'bearer',
                credential: 'session:example',
              },
            ],
          },
          ...recorded.backend.provider_presets,
        ],
      },
    },
  ),
  'task-list': scene(
    'A reply that tracks its work as a task list: done, under way, and still to do.',
    {
      ...stationWaits([
        ...station,
        {
          id: 'lab-task-list',
          threadId: stationWork ?? '',
          kind: 'assistant',
          state: 'complete',
          at: station.at(-1)?.at,
          text: [
            'Where things stand:',
            '',
            '- [x] Find why the third station failed validation',
            '- [x] Fix `formatDuration` and add a test',
            '- [/] Rerun the suite',
            '- [ ] Update the README',
          ].join('\n'),
        },
      ]),
    },
  ),
  images: scene(
    'A reply with three images to enlarge: a wide sheet of fine print to zoom into, a small picture, and an animation.',
    {
      ...stationWaits([
        ...station,
        {
          id: 'lab-images',
          threadId: stationWork ?? '',
          kind: 'assistant',
          state: 'complete',
          at: station.at(-1)?.at,
          text: imagesReply,
        },
      ]),
    },
  ),
  'document-reader': scene(
    'A multi-turn peer thread whose earlier reply stays folded while its latest architecture report opens on the canvas with full-width tables and a unified Document Reader.',
    {
      rows,
      commands: { list_workspace_files: composer.files },
      snapshot: {
        ...snapshot,
        config: { ...snapshot.config, chatTables: { fullWidth: true } },
      },
      selected: stationWork ?? '',
      transcripts: {
        [stationWork ?? '']: {
          ...transcripts[stationWork ?? ''],
          items: [
            {
              id: 'lab-doc-req-1',
              threadId: stationWork ?? '',
              kind: 'user',
              state: 'complete',
              from: finishedFix ?? '',
              at: '2026-12-07T14:05:00Z',
              text: 'Survey the local sync and distributed cache planes and send a quick checkpoint first.',
              message: {
                type: 'request',
                from: finishedFix ?? '',
                text: 'Survey the local sync and distributed cache planes and send a quick checkpoint first.',
              },
            },
            {
              id: 'lab-doc-reply-1',
              threadId: stationWork ?? '',
              kind: 'assistant',
              state: 'complete',
              to: finishedFix ?? '',
              at: '2026-12-07T14:09:00Z',
              text: 'Initial audit complete — mapped both storage modules and benchmark baselines. Writing the full architecture comparison next.',
            },
            {
              id: 'lab-doc-req-2',
              threadId: stationWork ?? '',
              kind: 'user',
              state: 'complete',
              from: finishedFix ?? '',
              at: '2026-12-07T14:11:00Z',
              text: 'Send the full comparison report with migration tradeoffs.',
              message: {
                type: 'request',
                from: finishedFix ?? '',
                text: 'Send the full comparison report with migration tradeoffs.',
              },
            },
            {
              id: 'lab-doc-reply-2',
              threadId: stationWork ?? '',
              kind: 'assistant',
              state: 'complete',
              to: finishedFix ?? '',
              at: '2026-12-07T14:22:00Z',
              text: [
                '*(Read-only exploration grounded on `origin/main` at `9b41e20`; no files were edited.)*',
                '',
                '---',
                '',
                '## 1. Current Architecture Comparison',
                '',
                'Today, **Local Sync** (client workspace plane) and **Distributed Cache** (multi-region API plane) operate as separate pipelines across persistence, invalidation, and replication:',
                '',
                '| Dimension | `crates/cache-local` + `sync-relay` | `crates/cache-distributed` + `edge-router` | Notes & Latency Target |',
                '| --- | --- | --- | --- |',
                '| **Workloads** | Desktop clients, offline workspaces, fast local search indexes | Public API (`api.example.dev`), batch workers, multi-region reads | Separate burst envelopes |',
                '| **Persistence** | Embedded SQLite WAL with encrypted local snapshot ring | Replicated PostgreSQL pool with write-ahead change stream | Independent retention policies |',
                '| **Invalidation** | Cursor-based peer delta feed over persistent WebSocket | Epoch-versioned pub/sub fanout with 50ms lease TTL | Converge on shared cursor epoch |',
                '| **Failure mode** | Stale read until reconnect; local edits queue safely | Read-through fallback to origin with bounded retry budget | Zero cross-plane blast radius |',
                '',
                '> **Key takeaway:** Unifying cursor metadata lets both planes share one invalidation log without coupling offline client writes to regional consensus.',
                '',
                '## 2. Persistence & Replication Model',
                '',
                '### 2.1 Shared Cursor Envelope',
                '',
                'Each write emits a monotonic `(epoch, seq)` watermark stored alongside the local WAL frame and replicated to edge routers in micro-batches.',
                '',
                '## 3. Rollout Strategy',
                '',
                '- Dual-emit cursor envelopes behind a read-only verification flag.',
                '- Compare invalidation lag histograms across both planes for 48 hours.',
                '- Cut over edge readers incrementally by region with instant fallback.',
                '',
                '## 4. Open Tradeoffs',
                '',
                '1. **Compaction cadence:** Shorter ring windows cut disk footprint but force full snapshots after long offline gaps.',
                '2. **Schema evolution:** Keep envelope headers additive so older desktop clients ignore unknown metadata keys.',
              ].join('\n'),
            },
          ],
        },
      },
    },
  ),
  'live-run': scene(
    'A turn still under way: each finished step on one line, the latest thought, and the chip for a tool it waits on.',
    {
      ...running(stationWork ?? '', {
        runningTools: liveSteps
          .filter((item) => item.kind === 'tool')
          .slice(-1)
          .map((item) => item.id),
        waitingOnTools: true,
      }),
      transcripts: { [stationWork ?? '']: { ...transcripts[stationWork ?? ''], items: liveSteps } },
    },
  ),
  composer: {
    ...composing,
    commands: { ...composing.commands, list_workspace_files: composer.files },
    threads: {
      ...composing.threads,
      '': { ...reads[''], plan: composer.plan },
      [planned]: {
        ...reads[planned],
        details: { ...(reads[planned].details as object), artifacts: [composer.plan] },
      },
    },
  },
  notices: withViews(
    scene(
      'One thread per notice: waiting on two threads (open), sleeping, disconnected, retired.',
      {
        ...withTitled({
          [welcome.title]: { status: 'delegating' },
          [fix.title]: {
            sleep: {
              until: '2030-01-15T09:00:00Z',
              reminder: 'Check whether the rounding fix has merged.',
              pending: false,
            },
          },
          [explain.title]: { status: 'disconnected' },
          [stationThread.title]: { placement: 'retired' },
        }),
        selected: welcome.id,
      },
    ),
    { closable: [], outstandingRequests: waitingOn },
  ),
  empty: scene('No threads, after the welcome is dismissed.', {
    ...none,
    snapshot: { ...snapshot, threads: [] },
  }),
  history: {
    ...scene('A week of results by day, with Up next and the summary preview.', {
      rows,
      snapshot,
      selected: finishedFix,
    }),
    threads: {
      ...recorded.threads,
      '': { ...recorded.threads[''], activity: historyReport(snapshot.threads) },
    },
    destination: 'history',
  },
  'new-thread': scene('A thread nobody has written in yet. It offers three starters.', {
    rows,
    snapshot,
    selected: first.id,
    unwritten: [first.id],
  }),
  'model-sharing': scene(
    'The model menu asking for the data sharing a model needs: open it (⌘/) and pick Example’s Kimi. Apply waits for the box.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: {
          ...snapshot.config,
          providers: [
            ...snapshot.config.providers,
            {
              id: 'example',
              name: 'Example',
              preset: 'example',
              api: 'responses',
              baseUrl: 'https://models.example.com/v1',
              auth: 'bearer',
              credential: 'session:example',
            },
          ],
        },
      },
      selected: first.id,
      unwritten: [first.id],
      backend: {
        ...recorded.backend,
        models: {
          ...recorded.backend.models,
          models: [
            {
              api: 'responses',
              endpoint: 'example',
              id: 'example/kimi-3.1-pro',
              model: 'kimi-3.1-pro',
              provider: 'example',
              providerName: 'Example',
            },
            ...recorded.backend.models.models,
          ],
        },
        provider_sharing: { accounts: ['example'], offers: [exampleSharing] },
        provider_sharing_set: {
          offer: { ...exampleSharing, enabled: true, asked: true, revision: 1 },
          changed: false,
        },
        provider_presets: [
          {
            id: 'example',
            name: 'Example',
            description: 'The models Example serves, with your Example account.',
            connect: 'sign-in',
            signIn: 'example',
            offer: {
              badge: 'Launch offer',
              title: 'Free Kimi 3.1 Pro',
              text: 'Sign up and use Kimi 3.1 Pro at no cost. Limits apply.',
              ground: ['#0a1433', '#183584', '#1f4196'],
              mark: ['#ffffff', '#f0f4ff', '#e3ebff'],
            },
            icon: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 6.5ZM3 17.5A2.5 2.5 0 0 1 5.5 15h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 17.5Z',
            default: false,
            order: 5,
            providers: [],
          },
          ...recorded.backend.provider_presets,
        ],
      },
    },
  ),
  'usage-limits': scene(
    'A signed-in provider with rolling 5-hour and weekly usage limit meters in the status bar and Settings → Providers.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: {
          ...snapshot.config,
          providers: [
            {
              id: 'example',
              name: 'Example',
              preset: 'example',
              api: 'responses',
              baseUrl: 'https://models.example.com/v1',
              auth: 'bearer',
              credential: 'session:example',
            },
            ...snapshot.config.providers,
          ],
          signIns: {
            example: {
              name: 'Example',
              issuer: 'https://auth.example.com',
              clientId: 'river-pilot',
            },
          },
        },
      },
      selected: finishedFix,
      commands: {
        sign_in_status: {
          signedIn: true,
          ready: true,
          requiresReauth: false,
          email: 'sam@example.com',
          plan: null,
          pending: false,
          error: null,
          codeSignIn: false,
          awaitingCode: false,
        },
      },
      backend: {
        ...recorded.backend,
        model_route: {
          provider: 'example',
          providerName: 'Example',
          groupName: 'Example',
          model: 'kimi-3.1-pro',
          baseUrl: 'https://models.example.com/v1',
          api: 'Responses',
          auth: 'session:example',
          account: 'example',
        },
        provider_limits: {
          accounts: ['example'],
          limits: [
            {
              account: 'example',
              name: 'Example',
              signIn: 1,
              windows: [
                {
                  id: 'five_hour',
                  label: '5-hour',
                  usedPercent: 28,
                  remainingPercent: 72,
                  resetsAt: new Date(Date.now() + (3 * 60 + 12) * 60_000).toISOString(),
                  windowSeconds: 18_000,
                },
                {
                  id: 'seven_day',
                  label: 'Weekly',
                  usedPercent: 16,
                  remainingPercent: 84,
                  resetsAt: new Date(Date.now() + (4 * 24 + 6) * 3_600_000).toISOString(),
                  windowSeconds: 604_800,
                },
              ],
              checkedAt: new Date().toISOString(),
            },
          ],
        },
      },
    },
  ),
  'needs-pulls': needsPullsScene(),
  'needs-fixes': scene(
    'Two cards only the user can act on: a sign-in that ran out, and a used-up limit that stopped a thread.',
    {
      rows,
      snapshot: {
        ...snapshot,
        config: {
          ...snapshot.config,
          providers: [
            {
              id: 'example',
              name: 'Example',
              preset: 'example',
              api: 'responses',
              baseUrl: 'https://models.example.com/v1',
              auth: 'bearer',
              credential: 'session:example',
            },
            ...snapshot.config.providers,
          ],
          signIns: {
            example: {
              name: 'Example',
              issuer: 'https://auth.example.com',
              clientId: 'river-pilot',
            },
          },
        },
        notices: [
          {
            id: 'sign-in-example',
            title: 'Sign in to Example again',
            text: 'Example ended this computer’s sign-in, so threads on its models wait. Signing in again lets them carry on from where they stopped.',
            signIn: 'example',
            account: 'example',
          },
          {
            id: 'limit-example',
            title: 'Example’s free limit is used up',
            text: 'The thread stopped on Model One until the limit resets. It can carry on with credits, or with another model from Models.',
            openProviders: true,
            overflowTarget: {
              preset: 'example',
              model: 'example/model-one',
              threadId: finishedFix ?? undefined,
            },
          },
        ],
      },
      selected: null,
      destination: 'inbox',
      commands: {
        sign_in_status: {
          signedIn: true,
          ready: false,
          requiresReauth: true,
          email: 'sam@example.com',
          plan: null,
          pending: false,
          error: null,
          codeSignIn: false,
          awaitingCode: false,
        },
      },
    },
  ),
  'model-menu-empty': {
    ...scene('The model menu when the only provider is a signed-in account that lists no models.', {
      rows,
      snapshot: {
        ...snapshot,
        config: {
          ...snapshot.config,
          providers: [
            {
              id: 'example',
              name: 'Example',
              preset: 'example',
              api: 'responses',
              baseUrl: 'https://models.example.com/v1',
              auth: 'bearer',
              credential: 'session:example',
            },
          ],
        },
      },
      selected: first.id,
      unwritten: [first.id],
      backend: {
        ...recorded.backend,
        models: { models: [], errors: [], unavailable: [], providers: ['example'] },
      },
    }),
    runs: 'model_palette',
  },
  palette: {
    ...opened,
    about: 'The command palette, open over a finished fix. Type to filter; Tab narrows.',
    commands: { ...opened.commands, list_workspace_files: palette.files },
    runs: 'command_palette',
  },
} satisfies Record<string, Scene>;

export type SceneName = keyof typeof scenes;
