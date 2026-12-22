import type { NeedsHuman, PullRequest, Thread } from '../../types';

/**
 * Pull requests waiting in Needs you, written by hand: one told by the host's rundown, one its
 * thread explained itself, one whose rundown could not be written so the card leads with its
 * description, and one that came with no description.
 */
const REPO = 'https://github.com/tidewatch/tidewatch';

const SEARCH = `<!-- template: say what changed -->
## Summary

Search on the station map marked the wrong letters when a name had an accent in it, and long station names ran over the edge of their label. Both are fixed.

## What changed

- Highlights now line up with the letters you typed
- Long names are cut at the edge of the label, with the full name on hover

\`\`\`ts
const start = foldedIndex(name, query);
\`\`\`

## Testing

- [x] Checked by hand on the station map
- [ ] Try it on a small phone`;

const COUNT = `The total on the dashboard counted today twice, so a week showed as eight days. It now counts each day once.

- Totals from before this change are not rewritten`;

interface Told {
  number: number;
  title: string;
  body: string;
  rundown: string | null;
  more?: Partial<PullRequest>;
}

const PULLS: Told[] = [
  {
    number: 121,
    title: 'fix(station-map): align search highlights and clip labels safely',
    body: SEARCH,
    rundown:
      'When you search the station map, the letters it marks are now the ones you typed, also in names with accents. Long station names stop at the edge of their label, and show in full when you point at them. Before, the wrong letters lit up and long names ran over the map. It hasn’t been tried on a small phone yet.',
    more: { reviewDecision: 'APPROVED' },
  },
  { number: 118, title: 'fix(dashboard): count each day once', body: COUNT, rundown: null },
  {
    number: 124,
    title: 'feat(alerts): quiet hours',
    body: COUNT,
    rundown: null,
    more: { checks: 'failed', reviewDecision: 'CHANGES_REQUESTED' },
  },
  { number: 126, title: 'chore: update the tide feed', body: '', rundown: null },
];

const record = ({ number, title, body, more }: Told, threadId = ''): PullRequest => ({
  id: `lab-pull-${number}`,
  threadId,
  url: `${REPO}/pull/${number}`,
  title,
  body,
  number,
  state: 'OPEN',
  isDraft: false,
  headRefName: `change-${number}`,
  headRefOid: '3f9a1c2e7b4d5a6c8e9f0a1b2c3d4e5f6a7b8c9d',
  baseRefName: 'main',
  reviewDecision: '',
  checks: 'passed',
  mergeable: 'MERGEABLE',
  mergedAt: null,
  lastCheckedAt: new Date().toISOString(),
  error: null,
  ...more,
});

const asked = (input: unknown) => {
  const url = String((input as { url?: unknown } | undefined)?.url);
  return PULLS.find((pull) => url.endsWith(`/pull/${pull.number}`));
};

export const pullReads = {
  pr_preview: (input: unknown) => {
    const pull = asked(input);
    return pull ? { pr: record(pull) } : { __error: 'Not a pull request the lab knows' };
  },
  pr_rundown: (input: unknown) => {
    const pull = asked(input);
    return pull
      ? { title: pull.title, body: pull.body, rundown: pull.rundown }
      : { __error: 'Not a pull request the lab knows' };
  },
};

export function pullNeeds(thread: Thread): NeedsHuman[] {
  const need = (
    number: number,
    title: string,
    minutes: number,
    more: Partial<NeedsHuman> = {},
  ): NeedsHuman => {
    // A card's own copy of its pull request comes without the description.
    const pr = {
      ...record(
        PULLS.find((pull) => pull.number === number)!,
        thread.id,
      ),
      body: undefined,
    };
    return {
      id: `lab-pull-need-${number}`,
      kind: 'pr_approval',
      declaredKind: 'pr_approval',
      dismissed: false,
      version: '',
      title,
      url: pr.url,
      threadId: thread.id,
      threadTitle: thread.title,
      since: new Date(Date.now() - minutes * 60_000).toISOString(),
      action: 'merge',
      pr,
      ...more,
    };
  };
  return [
    need(121, 'Station map search and text fixes · #121', 11),
    need(118, 'Dashboard total counts each day once · #118', 60),
    need(124, 'Quiet hours for tide alerts', 95, {
      action: 'changes requested',
      context:
        'People can choose hours when tide alerts stay silent; storm warnings still come through. Until now the only way was to turn alerts off. The reviewer wants storm warnings tested before this goes out, and I am on that now. It needs you because it adds a new setting everyone will see.',
    }),
    need(126, 'Update the tide feed · #126', 120),
  ];
}
