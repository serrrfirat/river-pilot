import type { LinkPreview } from '../../next/data/linkPreviews';
import type { TranscriptPage } from '../../transcripts';
import type { Item, Thread } from '../../types';
import { connectorPresets } from './connectors';

/**
 * An answer full of links, and what each leads to as `link_preview` tells it, written by hand.
 * The host takes a second over each, so a card's first moments show.
 */
const CARD = 'https://app.basecamp.com/1/buckets/2/card_tables/cards/3';
const TRIAGE = 'https://app.basecamp.com/1/buckets/2/card_tables/columns/4';
const ISSUE = 'https://linear.app/tidewatch/issue/TID-12/label-colours';
const PLAN = 'https://www.notion.so/tidewatch/Launch-plan-0123456789abcdef';
const PR = 'https://github.com/tidewatch/tidewatch/pull/121';
const PAGE = 'https://example.com/why-tides-rise-twice';
const CLOSED = 'https://example.org/members/report';

const day = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const icon = (id: string) => connectorPresets.find((preset) => preset.id === id)?.icon;

const previews: Record<string, LinkPreview> = {
  [CARD]: {
    state: 'ready',
    source: 'Basecamp',
    icon: icon('basecamp'),
    kind: 'Card',
    title: 'Tide alerts by text message',
    status: 'In review',
    place: 'Alerts',
    people: ['Bo Chen', 'Cy Diaz', 'Ana Lima'],
    comments: 4,
    updatedAt: day(3),
    body: 'People can ask for a text message an hour before high tide at any station they follow, and turn it off from the message itself.\n\nToday they have to keep the page open. Three marinas asked for this because their crews are on the water, not at a desk, when the tide turns.\n\nThis covers one message per tide. Storm warnings are a separate card.',
  },
  [TRIAGE]: {
    state: 'ready',
    source: 'Basecamp',
    icon: icon('basecamp'),
    kind: 'Column',
    title: 'Triage',
    place: 'Alerts',
    cards: 7,
    updatedAt: day(1),
    body: 'Anyone adds cards here.',
  },
  [ISSUE]: {
    state: 'ready',
    source: 'Linear',
    icon: icon('linear'),
    kind: 'Issue',
    label: 'TID-12',
    title: 'Pick the label colours for the station map',
    status: 'In Progress',
    place: 'Tides',
    people: ['Ana Lima'],
    due: '2027-01-04',
    updatedAt: day(0.1),
    body: 'Two colours, readable on the light map and the dark one.',
  },
  [PLAN]: { state: 'connect', source: 'Notion', icon: icon('notion') },
  [PR]: {
    state: 'ready',
    source: 'GitHub',
    icon: icon('github'),
    title: 'Mark the letters you typed',
    body: 'Search on the station map marked the wrong letters when a name had an accent in it, and long station names ran over the edge of their label. Both are fixed.',
  },
  [PAGE]: {
    state: 'ready',
    title: 'Why tides rise twice a day',
    body: 'The moon pulls the sea towards it, and leaves a second bulge behind on the far side.',
  },
};

export function labLinkPreview(asked: { url: string; ahead?: boolean }): Promise<LinkPreview> {
  const web = asked.url.startsWith('https://example.');
  const found: LinkPreview =
    web && asked.ahead ? { state: 'later' } : (previews[asked.url] ?? { state: 'none' });
  return new Promise((resolve) => setTimeout(resolve, 900, found));
}

/** What the Chief wrote down, as the file its answer links. */
export const labPlan = `---
status: draft
---
# Tide alerts plan

People who work on the water find out about high tide too late. A text message an hour before fixes that.

## What people get

- One message per tide, for each station they follow
- A reply of **stop** turns it off

\`\`\`ts
send(message);
\`\`\`

## Before launch

- [x] Agree on the wording
- [ ] Try it with the three marinas that asked

## Later

Storm warnings need their own sender, so they come after launch.
`;

/** The Chief's conversation, ending with a round-up of what is open. */
export function linksPage(chief: Thread, page: TranscriptPage, other?: string): TranscriptPage {
  const last = Math.max(0, ...page.items.map((item) => item.seq ?? 0));
  const said = (id: string, kind: Item['kind'], text: string, offset: number): Item =>
    ({
      id,
      threadId: chief.id,
      kind,
      state: 'complete',
      text,
      at: new Date().toISOString(),
      seq: last + offset,
    }) as Item;
  return {
    ...page,
    items: [
      ...page.items,
      said('lab-links-ask', 'user', 'What needs me at work today?', 1),
      said(
        'lab-links-answer',
        'assistant',
        `**Nothing urgent, but there are two things I’d follow up on.**

| Topic | What needs doing |
| --- | --- |
| [Tide alerts by text](${CARD}) | Bo expects your review. [PR #121](${PR}) still asks for you by name. |
| [Label colours](${ISSUE}) | Ana wants two colours picked by January 4. |

### New, no action needed

- **[Launch plan](${PLAN})** was updated this morning.
- ${other ? `[Memory growth](thread:${other}) is still being looked into.` : 'Memory growth is still being looked into.'}
- [Why tides rise twice](${PAGE}) is the page the marina linked, and [their report](${CLOSED}) is for members.

Seven cards wait in [Triage](${TRIAGE}). I wrote it all up in [the alerts plan](docs/alerts-plan.md).`,
        2,
      ),
    ],
  };
}
