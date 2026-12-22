import { children, shiftDate, slot } from '../../dailyOutline';
import type {
  DailyBlock,
  DailyDay,
  DailyFile,
  DailyOp,
  DailyPage,
  DailyPageView,
  Thread,
} from '../../types';

const pad = (value: number) => String(value).padStart(2, '0');
const localDay = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/**
 * Daily for the lab: today's page in a busy week, written by you and by the
 * sample threads, the day before it with what carried over, and an item's
 * page with results and files. It keeps every change the window sends, so
 * ticking, typing, nesting and pages behave as they do against the daemon.
 */
export function dailyLab(
  threads: readonly Thread[],
  {
    inbox,
  }: {
    /** The morning's inbox at the top of today, written by the Chief or being written. */
    inbox?: 'written' | 'writing';
  } = {},
) {
  const today = localDay(new Date());
  const yesterday = shiftDate(today, -1);
  const by = (title: string) => threads.find((thread) => thread.title === title)?.id ?? 'user';
  const profile = by('Profile the slow dashboard load');
  const split = by('Split the search service');
  const audit = by('Nightly dependency audit');
  const notes = by('Draft the release notes');
  const at = (date: string, hour: number, minute = 0) =>
    new Date(`${date}T${pad(hour)}:${pad(minute)}:00`).toISOString();
  let made = 0;
  const block = (
    date: string,
    text: string,
    author: string,
    extra: Partial<DailyBlock> = {},
  ): DailyBlock => ({
    id: `lab-daily-${++made}`,
    date,
    position: made,
    text,
    author,
    createdAt: at(date, 8, made),
    updatedAt: at(date, 9, made),
    revision: 1,
    ...extra,
  });

  const notesBefore = block(yesterday, 'Write the release notes for 1.4', 'user', {
    carriedTo: today,
  });
  const dashboard = block(
    today,
    'Dashboard load: **3.1 s → 1.4 s** with the forecast query cached',
    profile,
    { unread: true, page: 'lab-page-dashboard' },
  );
  const chief = threads.find((thread) => thread.delegate)?.id ?? 'user';
  const link = (id: string) => {
    const thread = threads.find((each) => each.id === id);
    return `[@${thread?.title ?? 'A thread'}](thread:${id})`;
  };
  const head = inbox
    ? block(today, inbox === 'written' ? '3 things to do today' : 'This morning’s inbox', chief, {
        inbox: true,
        unread: true,
        page: inbox === 'written' ? 'lab-page-inbox' : undefined,
      })
    : undefined;
  const inboxItems: DailyBlock[] =
    head && inbox === 'written'
      ? [
          block(
            today,
            'Reply to Ana on [LIN-482](https://linear.app/acme/issue/LIN-482) about the label colours, due today',
            chief,
            { parent: head.id, unread: true, page: 'lab-page-labels' },
          ),
          block(today, 'Prepare the 3 PM call with the search team', chief, {
            parent: head.id,
            unread: true,
            page: 'lab-page-call',
          }),
          block(today, `Look over ${link(notes)} before it goes out`, chief, {
            parent: head.id,
            checked: true,
          }),
        ]
      : [];
  const blocks: DailyBlock[] = [
    ...(head ? [head, ...inboxItems] : []),
    block(yesterday, 'Answer the checkout e2e question', 'user', { checked: true }),
    notesBefore,
    block(yesterday, 'Nightly audit: nothing new', audit, { checked: true }),
    block(today, 'Merge the OAuth device flow once the review is in', 'user'),
    block(today, 'Decide whether the flaky checkout e2e gets quarantined', 'user'),
    block(today, 'Write the release notes for 1.4', 'user', {
      carriedFrom: { date: yesterday, block: notesBefore.id },
    }),
    block(
      today,
      'Search split: the index builder is out; the query parser waits on review',
      split,
      { checked: true, page: 'lab-page-split' },
    ),
    dashboard,
    block(today, 'Ship the cache behind a flag', profile, { parent: dashboard.id }),
    block(today, 'Check memory with the cache on for an hour', 'user', {
      parent: dashboard.id,
    }),
    block(today, 'Dependency audit: 2 advisories, both in dev tools', audit, { checked: true }),
  ].map((each, index) => ({ ...each, position: index + 1 }));
  const shortToday = new Date(`${today}T12:00`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const inboxPage: DailyPage[] =
    head && inbox === 'written'
      ? [
          {
            id: 'lab-page-inbox',
            title: `Inbox, ${shortToday}`,
            body: [
              '## Running now',
              `- ${link(profile)} is caching the forecast query.`,
              '',
              '## Finished',
              `- ${link(audit)} found 2 advisories, both in dev tools.`,
              '',
              '## From Linear',
              '- [LIN-482](https://linear.app/acme/issue/LIN-482), the label colours, is due today. Ana asked for your call yesterday.',
            ].join('\n'),
            block: head.id,
            date: today,
            author: chief,
            results: [],
            unread: true,
            createdAt: at(today, 7, 12),
            updatedAt: at(today, 7, 14),
            revision: 1,
          },
          ...[
            {
              id: 'lab-page-labels',
              title: 'Label colours',
              body: 'Ana wants your eye on the new label colours before they go to print this evening. It is your taste they are after, so I haven’t answered for you. Tell me what you think and I’ll write it up for you to check.',
              block: inboxItems[0]!.id,
            },
            {
              id: 'lab-page-call',
              title: 'Search team call',
              body: 'The search team wants to know when their index moves to the new service. I can put the dates and the open questions on one page before three.',
              block: inboxItems[1]!.id,
            },
          ].map((page) => ({
            ...page,
            date: today,
            author: chief,
            results: [],
            unread: false,
            createdAt: at(today, 7, 13),
            updatedAt: at(today, 7, 13),
            revision: 1,
          })),
        ]
      : [];
  const splitDone = blocks.find((each) => each.page === 'lab-page-split')!;
  const pages: DailyPage[] = [
    ...inboxPage,
    {
      id: 'lab-page-split',
      title: 'Search split',
      body: 'Search is moving into its own service. The part that builds the index now runs there, and searching still works as before.\n\nThe part that reads what people type is written and waits on its review.',
      block: splitDone.id,
      date: today,
      author: split,
      results: [],
      unread: false,
      createdAt: at(today, 8, 20),
      updatedAt: at(today, 8, 20),
      revision: 1,
    },
    {
      id: 'lab-page-dashboard',
      title: 'Dashboard load',
      body: 'Where the 3.1 s went, and what caching the forecast query saves. Numbers are the median of ten cold loads on the staging box.',
      block: dashboard.id,
      date: today,
      author: profile,
      results: [
        {
          at: at(today, 7, 40),
          author: profile,
          text: 'The forecast query runs twice per load: once for the chart and once for the table. Together they are **1.9 s** of the 3.1 s.',
        },
        {
          at: at(today, 9, 5),
          author: profile,
          text: 'Cached for ten minutes, the load is **1.4 s**. The profile is attached.',
          files: ['lab-file-profile'],
        },
      ],
      unread: true,
      createdAt: at(today, 7, 30),
      updatedAt: at(today, 9, 5),
      revision: 1,
    },
  ];
  const files: DailyFile[] = [
    {
      id: 'lab-file-profile',
      name: 'dashboard-profile.json',
      kind: 'other',
      path: '/lab/daily/dashboard-profile.json',
      size: 48_213,
      author: profile,
      at: at(today, 9, 5),
      pages: ['lab-page-dashboard'],
    },
    {
      id: 'lab-file-grafana',
      name: 'Staging load times',
      kind: 'link',
      url: 'https://grafana.example.com/d/dashboard-load',
      size: 0,
      author: notes,
      at: at(today, 8, 0),
      pages: ['lab-page-dashboard'],
    },
  ];

  const day = (date: string): DailyDay => {
    // As the host counts them: what is ticked or carried over is done with here.
    const settled = (id?: string) =>
      blocks.some((each) => each.id === id && (each.checked || each.carriedTo));
    const unreadBlocks = blocks.filter(
      (each) => each.unread && !settled(each.id) && !settled(each.parent),
    );
    const unreadPages = pages.filter((each) => each.unread && !settled(each.block));
    return {
      date,
      today,
      blocks: blocks
        .filter((each) => each.date === date)
        .map((each) => ({ ...each, unread: unreadBlocks.includes(each) })),
      pages: pages
        .filter((page) => blocks.some((each) => each.date === date && each.page === page.id))
        .map((page) => ({
          id: page.id,
          title: page.title,
          author: page.author,
          results: page.results.length,
          unread: unreadPages.includes(page),
        })),
      unread: unreadBlocks.length + unreadPages.length,
      unreadDates: [...new Set([...unreadBlocks, ...unreadPages].map((each) => each.date))],
    };
  };
  const view = (id: string): DailyPageView => {
    const page = pages.find((each) => each.id === id);
    if (!page) throw new Error('No such page');
    const owner = blocks.find((each) => each.id === page.block);
    return {
      page,
      files: files.filter((file) => file.pages.includes(id)),
      block: owner && { id: owner.id, date: owner.date, text: owner.text },
    };
  };
  const find = (id: string) => {
    const found = blocks.find((each) => each.id === id);
    if (!found) throw new Error('That item is gone');
    return found;
  };
  const touch = (changed: DailyBlock, patch: Partial<DailyBlock>) =>
    Object.assign(changed, patch, { updatedAt: new Date().toISOString() });
  const run = (op: DailyOp): unknown => {
    switch (op.op) {
      case 'insert': {
        const now = new Date().toISOString();
        blocks.push({
          id: op.id,
          date: op.date,
          parent: op.under,
          position: slot(blocks, op.id, { under: op.under, after: op.after }),
          text: op.text,
          author: 'user',
          createdAt: now,
          updatedAt: now,
          revision: 1,
        });
        return { id: op.id, revision: 1 };
      }
      case 'edit': {
        const edited = find(op.block);
        touch(edited, { text: op.text, revision: edited.revision + 1 });
        return { id: edited.id, revision: edited.revision };
      }
      case 'check':
        touch(find(op.block), { checked: op.checked, unread: false });
        return null;
      case 'move': {
        const moved = find(op.block);
        const position = slot(blocks, moved.id, { under: op.under, after: op.after });
        touch(moved, { parent: op.under, position });
        return null;
      }
      case 'delete': {
        const doomed = new Set([op.block]);
        for (let grew = true; grew;) {
          grew = false;
          for (const each of blocks)
            if (each.parent && doomed.has(each.parent) && !doomed.has(each.id)) {
              doomed.add(each.id);
              grew = true;
            }
        }
        blocks.splice(0, blocks.length, ...blocks.filter((each) => !doomed.has(each.id)));
        return null;
      }
      case 'create_page': {
        const owner = find(op.block);
        const id = `lab-page-${pages.length + 1}`;
        const now = new Date().toISOString();
        pages.push({
          id,
          title: op.title,
          body: op.body ?? '',
          block: owner.id,
          date: owner.date,
          author: 'user',
          results: [],
          createdAt: now,
          updatedAt: now,
          revision: 1,
        });
        touch(owner, { page: id });
        return { id };
      }
      case 'update_page': {
        const page = view(op.page).page;
        Object.assign(page, {
          title: op.title ?? page.title,
          body: op.body ?? page.body,
          revision: page.revision + 1,
          updatedAt: new Date().toISOString(),
        });
        return { id: page.id, revision: page.revision };
      }
      case 'result':
        view(op.page).page.results.push({
          at: new Date().toISOString(),
          author: 'user',
          text: op.text,
        });
        return null;
      case 'attach': {
        const name = op.path.split('/').at(-1) || op.path;
        files.push({
          id: `lab-file-${files.length + 1}`,
          name,
          kind: 'other',
          path: op.path,
          size: 1024,
          author: 'user',
          at: new Date().toISOString(),
          pages: [op.page],
        });
        return null;
      }
      case 'seen':
        if (op.block) find(op.block).unread = false;
        if (op.page) view(op.page).page.unread = false;
        if (op.date)
          for (const each of blocks.filter((item) => item.date === op.date)) {
            each.unread = false;
            if (each.page) view(each.page).page.unread = false;
          }
        return null;
    }
  };
  return {
    backend: {
      daily: (params: { date?: string; page?: string }) =>
        params.page ? view(params.page) : day(params.date ?? today),
      daily_file_text: () => '',
    },
    /** The window's acts: Daily's ops change the page; the rest are accepted. */
    act: (args: { action?: unknown }) => {
      const action = args.action as { action?: string; op?: DailyOp } | undefined;
      return action?.action === 'daily' && action.op ? run(action.op) : null;
    },
    /** The day's top-level items, in order, for a test to read. */
    top: (date = today) => children(blocks.filter((each) => each.date === date)),
  };
}
