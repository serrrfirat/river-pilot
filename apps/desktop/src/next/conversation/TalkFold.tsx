import { memo, useState } from 'react';
import { Markdown } from '../../Markdown';
import { peerLabel } from '../../peerRows';
import type { Item } from '../../types';
import type { WorkRun } from '../../WorkBlock';
import { go } from '../data/route';
import { ownWords } from '../data/said';
import { latestReview, verdictWords } from '../data/verdict';
import { Icon } from '../ui/icons';
import { timeOf } from '../ui/time';
import { talkItems, talkWords, type TalkRun } from './talk';
import { WorkFold } from './WorkFold';

/**
 * A stretch of talk between threads, as one quiet line: "Heard from Fix the payout ledger · 3
 * messages". It opens to show each message as it was sent, for when the user wants the detail.
 */
export const TalkFold = memo(function TalkFold({
  run,
  names,
  cwd,
}: {
  run: TalkRun;
  names: Record<string, string>;
  cwd: string;
}) {
  const [open, setOpen] = useState(false);
  const items = talkItems(run);
  // A reviewer's report says its verdict in one word, so the line can too.
  const review = latestReview(items);
  const first = items[0]?.at;
  const last = items.at(-1)?.at;
  const span = first ? timeSpan(first, last) : '';
  // One message needs no count: the line already says who it came from.
  const sum = [items.length > 1 && `${items.length} messages`, span].filter(Boolean).join(' · ');
  return (
    <div className={`wf tk${open ? ' is-open' : ''}`}>
      <button
        className="wf-h"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`tk-i${review ? ` is-${review.verdict}` : ''}`}>
          <Icon
            name={!review ? 'message' : review.verdict === 'approved' ? 'check' : 'alert'}
            size={11}
            stroke={2.2}
          />
        </span>
        {review && (
          <span className={`tk-v is-${review.verdict}`}>{verdictWords(review.verdict)}</span>
        )}
        <span className="tk-w">{talkWords(run, names)}</span>
        {sum && <span className="wf-sum">{sum}</span>}
        <span className="wf-c">
          <Icon name="down" size={13} stroke={2} />
        </span>
      </button>
      {open && (
        <ol className="wis tk-l">
          {run.entries.map((entry) =>
            entry.kind === 'work' ? (
              <li key={entry.id} className="tk-work">
                <WorkFold run={entry as WorkRun} titles={names} />
              </li>
            ) : (
              <TalkMessage key={entry.id} item={entry as Item} names={names} cwd={cwd} />
            ),
          )}
        </ol>
      )}
    </div>
  );
});

function TalkMessage({
  item,
  names,
  cwd,
}: {
  item: Item;
  names: Record<string, string>;
  cwd: string;
}) {
  const other = item.to ?? item.from;
  const name = other ? (names[other] ?? 'Another thread') : undefined;
  // Most are plain messages: only a request, a result, a blocker and such say what they are.
  const label = item.peer
    ? peerLabel(item.peer)
    : item.kind === 'user' && item.from
      ? 'request'
      : '';
  const kind = label === 'message' ? '' : label;
  const who =
    item.kind === 'assistant'
      ? item.to
        ? 'Replied to'
        : 'Note'
      : item.scheduled
        ? 'Scheduled check-in'
        : undefined;
  return (
    <li className="tk-m">
      <div className="tk-n">
        {who && <span>{who}</span>}
        {name && other && (
          <button type="button" onClick={() => go({ page: 'thread', id: other })}>
            {name}
          </button>
        )}
        {kind && <span className="tk-k">{kind}</span>}
        {item.at && <span className="tk-t">{timeOf(item.at)}</span>}
      </div>
      <div className="tk-b md-body">
        <Markdown text={ownWords(item.text)} at={item.at} cwd={cwd} />
      </div>
    </li>
  );
}

/** "3:54 PM", or "3:54–3:56 PM" across minutes. */
function timeSpan(first: string, last: string | undefined): string {
  const from = timeOf(first);
  const to = last ? timeOf(last) : from;
  if (from === to) return from;
  const [fromTime, fromHalf] = from.split(' ');
  const [toTime, toHalf] = to.split(' ');
  return fromHalf && fromHalf === toHalf ? `${fromTime}–${toTime} ${toHalf}` : `${from}–${to}`;
}
