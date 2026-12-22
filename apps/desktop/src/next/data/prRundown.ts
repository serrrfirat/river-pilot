import { useEffect, useSyncExternalStore } from 'react';
import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { workflow } from '../../api';
import type { NeedsHuman, PullRequest } from '../../types';
import type { Verdict } from './verdict';

/** A pull request in words: what the host read, and the few plain sentences written from it. */
export interface PrRundown {
  title: string;
  /** Its own description, Markdown. */
  body: string;
  /** None when it has no description, or none could be written. */
  rundown: string | null;
}

interface Entry {
  value?: PrRundown;
  /** When the last read that answered did; 0 before one. */
  at: number;
  reading: boolean;
  /** The last read is over, whatever came of it. */
  settled: boolean;
  /** When the last read started; 0 before one. */
  tried: number;
}

/** How long a rundown is shown before opening its card asks whether the description changed. */
const FRESH_MS = 5 * 60_000;
const KEPT = 200;
/** Rundowns read ahead at once, so a full list doesn't crowd the model or GitHub. */
const AHEAD = 3;
/** How long after a read that failed the same one is read ahead again; opening its card doesn't wait. */
const RETRY_MS = 60_000;
const NONE: Entry = { at: 0, reading: false, settled: false, tried: 0 };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function put(url: string, entry: Entry) {
  entries.delete(url);
  entries.set(url, entry);
  for (const key of entries.keys()) {
    if (entries.size <= KEPT) break;
    if (!entries.get(key)!.reading) entries.delete(key);
  }
  for (const listener of listeners) listener();
}

function read(url: string) {
  const held = entries.get(url) ?? NONE;
  if (held.reading || Date.now() - held.at < FRESH_MS) return;
  const tried = Date.now();
  put(url, { ...held, reading: true, tried });
  void workflow<PrRundown>('', 'pr_rundown', { url })
    .then(
      (value) => put(url, { value, at: Date.now(), reading: false, settled: true, tried }),
      (error: unknown) => {
        // The card leads with the description's own words instead.
        console.debug('Pull request rundown', error);
        put(url, { ...held, reading: false, settled: true, tried });
      },
    )
    .then(readNext);
}

/** What waits to be read ahead, in the order the cards are listed. */
let ahead: readonly string[] = [];

function readNext() {
  let reading = 0;
  for (const entry of entries.values()) if (entry.reading) reading += 1;
  for (const url of ahead) {
    if (reading >= AHEAD) return;
    const { value, reading: busy, tried } = entries.get(url) ?? NONE;
    if (value || busy || Date.now() - tried < RETRY_MS) continue;
    read(url);
    reading += 1;
  }
}

/** Reads the rundowns of `urls` before their cards open, a few at a time and each once. */
export function readRundownsAhead(urls: readonly string[]) {
  ahead = urls;
  readNext();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The rundown of the pull request at `url`, read ahead or when its card opens; kept across cards. */
export function usePrRundown(url: string | undefined): Entry {
  useEffect(() => {
    if (url) read(url);
  }, [url]);
  return useSyncExternalStore(subscribe, () => (url && entries.get(url)) || NONE);
}

const parser = unified().use(remarkParse).use(remarkGfm);
/** About as much of a description as a card leads with. */
const LEAD = 360;

function plain(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'break') return ' ';
  return 'children' in node ? node.children.map(plain).join('') : '';
}

/**
 * The first plain sentences of a description, for a card with no rundown: its opening
 * paragraphs, or its first list when it has none. Headings, code, tables and HTML stay out.
 */
export function leadOf(body: string): string {
  const tree: Root = parser.parse(body);
  const paragraphs = tree.children.filter((node) => node.type === 'paragraph').map(plain);
  const list = tree.children.find((node) => node.type === 'list');
  const parts = paragraphs.some((text) => text.trim())
    ? paragraphs
    : (list?.children ?? []).map((item) => {
        const first = item.children.find((node) => node.type === 'paragraph');
        const text = first ? plain(first).trim() : '';
        return text && !/[.!?:;]$/.test(text) ? `${text}.` : text;
      });
  let lead = '';
  for (const part of parts) {
    const text = part.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (lead && lead.length + text.length > LEAD) break;
    lead += `${lead ? ' ' : ''}${text}`;
  }
  if (lead.length <= LEAD) return lead;
  const head = lead.slice(0, LEAD);
  const end = head.lastIndexOf('. ');
  return end > LEAD / 3 ? head.slice(0, end + 1) : `${head.slice(0, head.lastIndexOf(' '))}…`;
}

/** How a pull request stands, and what it waits for, as the card says it. */
export interface PrStanding {
  tone: 'ok' | 'bad' | 'wait';
  words: string;
}

/**
 * Whether the checks passed, what the reviewer said, and what it needs now, in one or two
 * plain sentences. `asks` names the thread that brought it to the user.
 */
export function standingOf(
  pr: PullRequest | undefined,
  action: NeedsHuman['action'],
  verdict: Verdict | undefined,
  asks: string,
): PrStanding {
  if (pr?.state === 'MERGED' || action === 'merged') return { tone: 'ok', words: 'It’s merged.' };
  if (pr?.state === 'CLOSED' || action === 'closed')
    return { tone: 'wait', words: 'It was closed without being merged.' };
  if (!pr) return { tone: 'wait', words: `${asks} brought this to you.` };
  const changes = pr.reviewDecision === 'CHANGES_REQUESTED' || verdict === 'changes';
  const approved = !changes && (pr.reviewDecision === 'APPROVED' || verdict === 'approved');
  const failed = pr.checks === 'failed' || pr.checks === 'cancelled';
  const checks = failed
    ? 'Some checks failed'
    : pr.checks === 'pending'
      ? 'Checks are still running'
      : pr.checks === 'passed'
        ? 'Checks passed'
        : '';
  const review = changes
    ? 'the reviewer asked for changes'
    : approved
      ? 'a reviewer approved it'
      : '';
  const said = [checks, review].filter(Boolean).join(failed === changes ? ' and ' : ', but ');
  const next =
    action === 'merge'
      ? `${asks} is waiting for your go-ahead to merge it.`
      : action === 'approve'
        ? 'GitHub needs an approving review before it can be merged.'
        : action === 'conflict'
          ? 'It clashes with newer work and has to be updated first.'
          : action === 'behind'
            ? 'It has to catch up with newer work first.'
            : action === 'blocked'
              ? 'The repository’s rules still hold it back.'
              : action === 'draft'
                ? 'It’s still a draft.'
                : action === 'queued' || action === 'armed'
                  ? 'It merges by itself once GitHub is ready.'
                  : '';
  const first = said && `${said[0].toUpperCase()}${said.slice(1)}.`;
  const words = [first, next].filter(Boolean).join(' ');
  return {
    tone: failed || changes || action === 'conflict' ? 'bad' : action === 'merge' ? 'ok' : 'wait',
    words: words || `${asks} brought this to you.`,
  };
}
