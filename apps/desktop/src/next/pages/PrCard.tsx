import { useEffect, useId, useMemo, useState } from 'react';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl } from '../../openLink';
import { stripHtmlComments } from '../../PrDescription';
import { pullRequestUrl, refreshPrPreview, usePrPreview } from '../../prPreviews';
import { reportUnscoped } from '../../report';
import type { Item } from '../../types';
import { useTranscript } from '../../useTranscript';
import { dismissNeed } from '../data/actions';
import { chiefOf } from '../data/model';
import { leadOf, readRundownsAhead, standingOf, usePrRundown } from '../data/prRundown';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { reviewOfPr } from '../data/verdict';
import { Icon } from '../ui/icons';
import { ago } from '../ui/time';

/*
 * A pull request that waits on the user, told so they can decide on it here: what changes in
 * plain words, how it stands, and its own description folded under that. GitHub is a quiet link.
 */

const NO_ITEMS: Item[] = [];
/** How long the card waits for the rundown before it leads with the description's own words. */
const PATIENCE_MS = 8_000;

/** What a card says about its pull request; nothing for a card without one. */
export interface PrWords {
  url: string;
  /** What changes, in plain sentences: the thread's own, the rundown, or the description's lead. */
  lead?: string;
  /** The rundown is still being written. */
  writing: boolean;
  /** Its own description, Markdown; `undefined` until it is known. */
  body?: string;
}

const urlOf = (need: HumanNeed) => pullRequestUrl(need.url) ?? pullRequestUrl(need.pr?.url);
/** Whether the card's own words tell the change, so it needs no rundown. */
const explains = (need: HumanNeed) => !!(need.context?.trim() || need.body?.trim());

/**
 * Has every waiting card's pull request read by the time its card opens: from when the app
 * starts, and as cards arrive, on whichever page the user is.
 */
export function usePrWordsAhead(needs: readonly HumanNeed[]) {
  useEffect(() => {
    const waiting = needs.filter((need) => !need.dismissed && urlOf(need));
    for (const url of new Set(waiting.map((need) => urlOf(need)!))) refreshPrPreview(url);
    readRundownsAhead([
      ...new Set(waiting.filter((need) => !explains(need)).map((need) => urlOf(need)!)),
    ]);
  }, [needs]);
}

/** The words of `need`'s pull request. A card that explains itself needs no rundown. */
export function usePrWords(need: HumanNeed): PrWords | undefined {
  const url = urlOf(need);
  const explained = explains(need);
  const preview = usePrPreview(url);
  const { value, settled } = usePrRundown(explained ? undefined : url);
  useEffect(() => {
    if (url) refreshPrPreview(url);
  }, [url]);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, []);
  const raw = preview.pr?.body ?? value?.body;
  const body = useMemo(() => (raw === undefined ? undefined : stripHtmlComments(raw)), [raw]);
  const own = useMemo(() => (body ? leadOf(body) : ''), [body]);
  if (!url) return undefined;
  if (explained) return { url, writing: false, body };
  // The description's words stand in once the rundown has failed or is slow, not before.
  const writing = !value?.rundown && !settled && !(late && own);
  return { url, lead: value?.rundown || (writing ? undefined : own) || undefined, writing, body };
}

/** The part of the card about its pull request, under its question. */
export function PrBrief({ need, words }: { need: HumanNeed; words: PrWords }) {
  const preview = usePrPreview(words.url);
  const pr = need.pr ?? preview.pr;
  const { items } = useTranscript(transcripts, pr?.threadId || need.threadId, NO_ITEMS);
  const verdict = useMemo(() => pr && reviewOfPr(items, pr)?.verdict, [items, pr]);
  const standing = standingOf(pr, need.action, verdict, need.threadTitle || 'Its thread');
  const old = need.pr?.error || preview.error;
  return (
    <div className="prb">
      {words.lead ? (
        <p className="prb-lead">{words.lead}</p>
      ) : words.writing ? (
        <div className="ic-sk" role="status" aria-label="Reading the pull request">
          <i />
          <i />
        </div>
      ) : (
        !need.context &&
        !need.body && (
          <p className="prb-lead is-none">
            {words.body === undefined
              ? 'GitHub can’t be reached, so its description isn’t here yet.'
              : 'It came without a description. Ask below what it changes.'}
          </p>
        )
      )}
      <p className={`prb-now is-${standing.tone}`}>
        <Icon
          name={standing.tone === 'ok' ? 'check' : standing.tone === 'bad' ? 'alert' : 'clock'}
          size={15}
          stroke={standing.tone === 'ok' ? 2.4 : undefined}
        />
        <span>
          {standing.words}
          {old && pr?.lastCheckedAt && (
            <small> GitHub can’t be reached; this is from {ago(pr.lastCheckedAt)}.</small>
          )}
        </span>
      </p>
      {words.body && <Description body={words.body} threadId={need.threadId} />}
    </div>
  );
}

/** The pull request's own description, folded until asked for. */
function Description({ body, threadId }: { body: string; threadId: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={`prb-own${open ? ' is-open' : ''}`}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((now) => !now)}
      >
        <Icon name="right" size={14} stroke={2} />
        The full description
      </button>
      {open && (
        <div className="md-body" id={id}>
          <Markdown text={body} threadId={threadId} />
        </div>
      )}
    </div>
  );
}

/** Under the card: the answer goes in the box below it, so here is only setting it aside. */
export function PrBar({ need, url, onDone }: { need: HumanNeed; url: string; onDone(): void }) {
  const chief = useApp((state) => !!chiefOf(state.threads));
  return (
    <div className="dec-bar">
      {!chief && (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => go({ page: 'thread', id: need.threadId })}
        >
          Answer in the thread
        </button>
      )}
      <button
        className="btn ring lg"
        type="button"
        onClick={() => void dismissNeed(need).then(onDone, reportUnscoped)}
      >
        Set aside
      </button>
      <span className="grow" />
      <button
        className="link"
        type="button"
        onClick={() => void openWebUrl(url).catch(reportUnscoped)}
      >
        Open on GitHub
      </button>
    </div>
  );
}
