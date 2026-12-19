import type {
  MemoryJournalEntry,
  MemoryList,
  MemoryNote,
  MemoryNoteUsage,
  MemoryOp,
  MemoryUsage,
  Thread,
} from '../../types';

/** The sample project's repository, as a thread's workspace names it. */
export const LAB_REPOSITORY = '/Users/dev/Code/river-pilot-sandbox/.git';

/**
 * Memory for the lab: what you said and what the sample threads learned in a
 * busy week, filed into folders by the memory agent, with one proposal
 * waiting for you, one memory retired, and the journal of who changed what.
 * It keeps every change the window sends, as the daemon does, and calls
 * `changed` after each so the window reads memory again.
 */
export function memoryLab(threads: readonly Thread[], changed: () => void = () => {}) {
  const by = (title: string) => threads.find((thread) => thread.title === title)?.id;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const day = 24 * 60;
  const repo = `repo:${LAB_REPOSITORY}`;
  const dreamer = by('Welcome to River Pilot') ?? 'lab-memory-agent';
  let made = 0;
  let entries = 0;
  const notes: MemoryNote[] = [];
  /** Oldest first, as the daemon keeps it. */
  const journal: MemoryJournalEntry[] = [];
  const log = (
    op: string,
    note: MemoryNote,
    actor: MemoryJournalEntry['actor'],
    at: string,
    extra: Partial<MemoryJournalEntry> = {},
  ) =>
    journal.push({
      id: `lab-memory-entry-${++entries}`,
      batch: `lab-memory-batch-${entries}`,
      at,
      actor,
      op,
      note: note.id,
      before: null,
      after: { ...note },
      reason: null,
      purged: false,
      ...extra,
    });
  const remember = (
    text: string,
    fields: Partial<MemoryNote> & Pick<MemoryNote, 'kind' | 'scope'>,
    at: string,
  ): MemoryNote => {
    const note: MemoryNote = {
      id: `lab-memory-${++made}`,
      class: 'directive',
      status: 'verified',
      author: { who: 'human' },
      importance: 5,
      recordedAt: at,
      evidence: [],
      revision: 1,
      text,
      ...fields,
    };
    notes.push(note);
    const thread = note.author.thread;
    log(
      'create',
      note,
      note.author.who === 'human'
        ? { kind: 'human', action: 'approve' }
        : { kind: 'agent', thread: thread ?? dreamer },
      at,
    );
    return note;
  };
  const learned = (thread: string | undefined): Partial<MemoryNote> => ({
    class: 'note',
    author: { who: 'agent', thread },
  });

  remember(
    'Never point a test at my real database. Use the fixture database the test runner makes.',
    { kind: 'rule', scope: 'global', path: 'Testing', title: 'Tests never touch my database' },
    ago(3 * day),
  );
  remember(
    'Keep pull requests under 400 changed lines. Split anything bigger into a stack.',
    { kind: 'preference', scope: 'global', path: 'Reviews', title: 'Small pull requests' },
    ago(2 * day + 300),
  );
  remember(
    'Environment variables take the RIVER_PILOT_ prefix. The old TIDE_ names are read for one more release.',
    {
      ...learned(by('Rename env vars to the RIVER_PILOT_ prefix')),
      kind: 'fact',
      scope: repo,
      path: 'Tooling',
    },
    ago(2 * day + 120),
  );
  const audit = remember(
    'Run the dependency audit with npm audit.',
    { ...learned(by('Nightly dependency audit')), kind: 'procedure', scope: repo, path: 'Tooling' },
    ago(2 * day),
  );
  const cache = remember(
    'Dashboard queries go through the forecast cache. A cold cache adds about 1.7 s to the first load.',
    {
      ...learned(by('Profile the slow dashboard load')),
      kind: 'fact',
      scope: repo,
      title: 'Cold forecast cache',
    },
    ago(day + 200),
  );
  remember(
    'Use pnpm in this repository, never npm or yarn.',
    { kind: 'rule', scope: repo, path: 'Tooling', title: 'pnpm only' },
    ago(day + 60),
  );
  remember(
    'Amounts are integer cents everywhere in Payments, never a float.',
    {
      kind: 'rule',
      scope: 'repo:/Users/dev/Code/payments-service/.git',
      path: 'Payments',
      title: 'Money is integer cents',
      author: { who: 'human', thread: by('Profile the slow dashboard load') },
    },
    ago(7 * 60),
  );
  remember(
    'Search index rebuilds run at 02:00. Don’t deploy search between 01:45 and 02:30.',
    {
      ...learned(by('Split the search service')),
      kind: 'procedure',
      scope: 'repo:git@example.com:acme/search.git',
      path: 'Deploys',
      title: 'No search deploys during the rebuild',
    },
    ago(5 * 60),
  );
  remember(
    'The checkout e2e suite flakes on CI when the payment sandbox is slow. Run it once more before investigating.',
    {
      ...learned(by('Profile the slow dashboard load')),
      kind: 'fact',
      scope: repo,
      path: 'Testing/Flaky tests',
      title: 'Checkout e2e flakes on a slow sandbox',
    },
    ago(3 * 60),
  );
  const proposal = remember(
    'Release notes list user-facing changes first, each linked to its pull request.',
    {
      ...learned(by('Draft the release notes')),
      status: 'candidate',
      proposes: 'directive',
      kind: 'preference',
      scope: 'global',
      path: 'Writing',
      title: 'Release notes order',
    },
    ago(40),
  );

  // What the memory agent did on its own last night: filed the cache note, retired the npm one.
  const touch = (note: MemoryNote, patch: Partial<MemoryNote>) => {
    const before = { ...note };
    Object.assign(note, patch, { revision: note.revision + 1 });
    return before;
  };
  const night = ago(9 * 60);
  log('edit', cache, { kind: 'dreamer', thread: dreamer }, night, {
    before: touch(cache, { path: 'Performance' }),
    after: { ...cache },
    reason: 'filed under Performance',
    revertible: true,
  });
  log('invalidate', audit, { kind: 'dreamer', thread: dreamer }, night, {
    before: touch(audit, { status: 'retired', retiredAt: night }),
    after: { ...audit },
    reason: 'this repository uses pnpm',
    revertible: true,
  });
  journal.sort((a, b) => a.at.localeCompare(b.at));

  const usage: MemoryUsage = {
    notes: Object.fromEntries(
      notes.map((note, index): [string, MemoryNoteUsage] => [
        note.id,
        { exposures: 40 - index * 3, recalls: index % 3, threads: {}, lastAt: ago(index * 30) },
      ]),
    ),
    lastDream: {
      id: 'lab-dream',
      at: night,
      slot: 'morning',
      read: threads.slice(0, 6).map((thread) => thread.id),
      proposed: [],
      filed: [cache.id],
      retired: [audit.id],
    },
    dreamHours: [6, 18],
  };

  const find = (id: string) => {
    const note = notes.find((each) => each.id === id);
    if (!note) throw new Error(`unknown memory note ${id}`);
    return note;
  };
  const current = (note: MemoryNote, revision: number) => {
    if (note.revision !== revision)
      throw new Error(
        `memory note ${note.id} is at revision ${note.revision}, not ${revision}; read it again`,
      );
    if (note.status === 'retired')
      throw new Error(`memory note ${note.id} is retired; record a new one instead`);
  };
  const approvals = new Map<string, MemoryNote>();
  const human = (action: string): MemoryJournalEntry['actor'] => ({ kind: 'human', action });

  const run = (op: MemoryOp): unknown => {
    switch (op.op) {
      case 'list':
        return {
          setting: {
            enabled: true,
            defaults: { consume: true, capture: true },
            inference: { enabled: true },
          },
          revision: entries,
          ceiling: 60,
          targetLines: 120,
          targetBytes: 8192,
          notes: notes.map((note) => ({ ...note })),
          choices: {},
        } satisfies MemoryList;
      case 'usage':
        return usage;
      case 'journal': {
        const newest = [...journal].reverse();
        const start = op.before ? newest.findIndex((entry) => entry.id === op.before) + 1 : 0;
        const limit = op.limit ?? 100;
        return {
          entries: newest.slice(start, start + limit),
          more: start + limit < newest.length,
          total: newest.length,
        };
      }
      case 'approve': {
        const again = op.request && approvals.get(op.request);
        if (again) return again;
        if (!op.text.trim()) throw new Error('a memory has words');
        const note = remember(op.text, { kind: op.kind, scope: op.scope ?? 'global' }, ago(0));
        if (op.request) approvals.set(op.request, note);
        return note;
      }
      case 'edit': {
        const note = find(op.id);
        current(note, op.revision);
        const before = touch(note, {
          ...(op.text !== undefined ? { text: op.text } : {}),
          ...(op.scope !== undefined ? { scope: op.scope } : {}),
          ...(op.kind !== undefined ? { kind: op.kind } : {}),
          ...(op.path !== undefined ? { path: op.path || null } : {}),
          ...(op.title !== undefined ? { title: op.title || null } : {}),
        });
        log('edit', note, human('edit'), ago(0), { before });
        return note;
      }
      case 'invalidate': {
        const note = find(op.id);
        current(note, op.revision);
        const before = touch(note, { status: 'retired', retiredAt: ago(0) });
        log('invalidate', note, human('invalidate'), ago(0), { before });
        return note;
      }
      case 'promote': {
        const candidate = find(op.id);
        current(candidate, op.revision);
        const again = op.request && approvals.get(op.request);
        if (again) return again;
        const directive = remember(
          candidate.text,
          {
            kind: candidate.kind,
            scope: candidate.scope,
            path: candidate.path,
            title: candidate.title,
            replaces: candidate.id,
          },
          ago(0),
        );
        const before = touch(candidate, { status: 'retired', retiredAt: ago(0) });
        log('invalidate', candidate, human('approve'), ago(0), { before });
        if (op.request) approvals.set(op.request, directive);
        return directive;
      }
      case 'purge': {
        const gone = new Set([op.id, ...(op.also ?? [])]);
        find(op.id);
        for (let index = notes.length - 1; index >= 0; index--)
          if (gone.has(notes[index].id)) notes.splice(index, 1);
        for (const entry of journal)
          if (gone.has(entry.note))
            Object.assign(entry, { before: null, after: null, purged: true, revertible: false });
        log('purge', { id: op.id } as MemoryNote, human('purge'), ago(0), {
          after: null,
          purged: true,
        });
        return { purged: op.id };
      }
      case 'revert': {
        const entry = journal.find((each) => each.id === op.entry);
        if (!entry?.revertible || !entry.before)
          throw new Error('only the memory agent’s own change can be taken back');
        const note = find(entry.note);
        const before = touch(note, {
          ...entry.before,
          id: note.id,
          revision: note.revision,
          retiredAt: entry.before.retiredAt ?? null,
        });
        entry.revertible = false;
        log('edit', note, human('edit'), ago(0), { before, reason: 'took back Memory’s change' });
        return note;
      }
      case 'preview':
      case 'choose':
        return null;
    }
  };

  return {
    /** The window's acts: memory's ops change memory; the rest are accepted. */
    act: (args: { action?: unknown }) => {
      const action = args.action as { action?: string; op?: MemoryOp } | undefined;
      if (action?.action !== 'memory' || !action.op) return null;
      const result = run(action.op);
      if (!['list', 'usage', 'journal', 'preview'].includes(action.op.op)) changed();
      return result;
    },
    /** Every memory, for a test to read. */
    notes: () => notes,
    /** The memory a thread proposes and waits on you for, which Needs you asks about. */
    proposal,
  };
}
