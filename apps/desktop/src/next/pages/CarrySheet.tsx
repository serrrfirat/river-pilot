import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorText, report } from '../../report';
import { useModelCatalog } from '../../model-catalog';
import { busyStatus } from '../../threadMenu';
import type { Thread } from '../../types';
import {
  carryThread,
  previewCarry,
  thisComputer,
  type Carried,
  type CarryPreview,
  type Destination,
} from '../data/cloud';
import { useWake } from '../data/machines';
import { titleOf } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { modelParts } from '../../models';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What a folder's unfinished work comes to, in words. */
export function workWords({ changed = 0, unpushed = 0 }: CarryPreview): string {
  const parts = [
    changed > 0 && `${count(changed, 'changed file')} not committed yet`,
    unpushed > 0 && `${count(unpushed, 'commit')} not pushed yet`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Nothing unfinished: its work is all pushed';
}

/** A repository's URL as people say it: `owner/name` on GitHub. */
const repositoryWords = (url: string) =>
  url
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/^https?:\/\//, '')
    .replace(/\.git$/, '');

/**
 * Continue a thread on another computer: what goes along, what stays, and that the one here
 * closes, before anything moves. The sheet can be closed while the thread is on its way.
 */
export function CarrySheet({
  thread,
  to,
  back,
  close,
}: {
  thread: Thread;
  to: Destination;
  /** It comes back to this computer rather than going to the cloud. */
  back: boolean;
  close(): void;
}) {
  const [preview, setPreview] = useState<CarryPreview | null>(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState('');
  /** It moved, but some of the threads working for it could not. */
  const [split, setSplit] = useState<{ id: string; stayed: Carried['stayed'] } | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    previewCarry({ id: thread.id }).then(
      (read) => shown.current && setPreview(read),
      (failure: unknown) =>
        shown.current && setPreview({ refused: `Its folder can’t be read: ${errorText(failure)}` }),
    );
    return () => {
      shown.current = false;
    };
  }, [thread.id]);
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config, back ? undefined : to.id || undefined);
  // Its models are read there, and it is about to be sent a thread.
  useWake(back ? undefined : to.id);
  const list = 'list' in catalog ? catalog.list : undefined;
  const model = thread.model || config.defaultModel;
  // A listing that failed, or one still loading, says nothing about the model.
  const lacks =
    !to.starting &&
    !!list &&
    !list.errors.length &&
    !!model &&
    !list.models.some((each) => each.id === model);
  const place = back ? thisComputer() : to.name;
  const busy = busyStatus(thread.status);
  const ready = !!preview && !preview.refused && !to.blocked;
  const start = () => {
    if (!ready) return;
    setMoving(true);
    setError('');
    carryThread(thread, to.id).then(
      ({ created, carried }) => {
        if (!shown.current) return;
        if (carried?.stayed.length) return setSplit({ id: created.id, stayed: carried.stayed });
        close();
        go({ page: 'thread', id: created.id }, { replace: true });
      },
      (failure: unknown) => {
        // With the sheet gone there is no form to say it in: the thread's agent hears it.
        if (!shown.current) return report(failure, thread.id);
        setMoving(false);
        setError(errorText(failure));
      },
    );
  };
  const left = preview?.left ?? [];
  const more = (preview?.leftCount ?? left.length) - 3;
  const workers = preview?.workers ?? 0;
  if (split) return <Split place={place} {...split} close={close} />;
  return (
    <Sheet
      title={back ? `Continue on ${place}?` : 'Continue in cloud?'}
      about={
        <>
          “{titleOf(thread)}” continues on {place} with its whole conversation. This one closes and
          links to it.
        </>
      }
      className="sm"
      close={close}
    >
      {preview?.refused ? (
        <p className="cy-no" role="status">
          <Icon name="alert" size={15} />
          {preview.refused}.
        </p>
      ) : (
        <dl className="cy-rows" aria-busy={!preview}>
          <Line term="Project">
            {preview ? repositoryWords(preview.repository ?? '') : <Waiting />}
          </Line>
          <Line term="Its work">{preview ? workWords(preview) : <Waiting />}</Line>
          {left.length > 0 && (
            <Line
              term="Stays behind"
              note="They look like keys. If the work needs them, add them there yourself."
            >
              {left.slice(0, 3).join(', ')}
              {more > 0 && ` and ${more} more`}
            </Line>
          )}
          {workers > 0 && (
            <Line term="With it">
              {count(workers, 'thread')} working for it {workers === 1 ? 'moves' : 'move'} too
            </Line>
          )}
          {to.blocked && (
            <Line term="Where">
              {to.starting && <span className="spin sm" />} {to.blocked}
            </Line>
          )}
          {busy && <Line term="Right now">Its turn stops here and picks up there</Line>}
          {lacks && (
            <Line term="Model">
              {modelParts(list, model).name} isn’t set up on {place}. Pick another there, or add it
              in Settings first
            </Line>
          )}
        </dl>
      )}
      {error && (
        <p className="sh-err" role="alert">
          {error}
        </p>
      )}
      <footer className="sh-f">
        <span role="status">{moving && 'You can close this. It keeps going.'}</span>
        <button className="btn ghost" type="button" onClick={close}>
          {moving || preview?.refused ? 'Close' : 'Cancel'}
        </button>
        {!preview?.refused && (
          <button
            className="btn pri"
            type="button"
            data-first
            disabled={!ready || moving}
            aria-busy={moving}
            onClick={start}
          >
            {moving && <span className="spin sm" />}
            {moving ? `Sending to ${place}…` : back ? `Continue on ${place}` : 'Continue in cloud'}
          </button>
        )}
      </footer>
    </Sheet>
  );
}

/** The thread moved without some of the threads working for it: which, and why. */
function Split({
  place,
  id,
  stayed,
  close,
}: {
  place: string;
  id: string;
  stayed: Carried['stayed'];
  close(): void;
}) {
  return (
    <Sheet
      title={`It continues on ${place}`}
      about={
        stayed.length === 1
          ? 'One thread couldn’t move. It keeps working for it from where it is.'
          : `${stayed.length} threads couldn’t move. They keep working for it from where they are.`
      }
      className="sm"
      close={close}
    >
      <dl className="cy-rows">
        {stayed.map((each) => (
          <Line key={each.id} term={each.title}>
            {each.why}
          </Line>
        ))}
      </dl>
      <footer className="sh-f">
        <span />
        <button className="btn ghost" type="button" onClick={close}>
          Close
        </button>
        <button
          className="btn pri"
          type="button"
          data-first
          onClick={() => {
            close();
            go({ page: 'thread', id }, { replace: true });
          }}
        >
          Open it
        </button>
      </footer>
    </Sheet>
  );
}

function Line({ term, note, children }: { term: string; note?: string; children: ReactNode }) {
  return (
    <div>
      <dt>{term}</dt>
      <dd>
        {children}
        {note && <small>{note}</small>}
      </dd>
    </div>
  );
}

const Waiting = () => <span className="cy-wait">Reading its folder…</span>;
