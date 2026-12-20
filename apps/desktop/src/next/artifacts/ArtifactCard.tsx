import { memo, useMemo, useRef, useState, type CSSProperties } from 'react';
import { PAGE_WIDTH, PageThumbnail, useArtifactFace, useNearScreen } from '../../ArtifactGallery';
import { downloadBrief } from '../../briefDownload';
import { usePlanReference } from '../../planStore';
import { report } from '../../report';
import type { Item, PlanSummary, Thread } from '../../types';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { whenOf } from '../ui/time';
import { toggleBeside, useBeside } from './beside';
import { madeDocument } from './library';
import { PlanBuild } from './PlanBuild';

/**
 * An artifact drawn small, `width` pixels across: its page in a scriptless, offline frame, or
 * the opening of its text. It reads and draws only near the screen.
 */
export function Likeness({ brief, width }: { brief: PlanSummary; width: number }) {
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const near = useNearScreen(element);
  const [drawn, setDrawn] = useState(false);
  const { face, missing } = useArtifactFace(brief, near);
  return (
    <span
      ref={setElement}
      className="artifact-tile-page"
      data-state={face && !('html' in face && !drawn) ? 'ready' : missing ? 'missing' : 'loading'}
      style={
        {
          '--artifact-scale': width / PAGE_WIDTH,
          '--artifact-page': `${PAGE_WIDTH}px`,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      {face && 'html' in face && near && (
        <PageThumbnail html={face.html} title={brief.title} onDrawn={setDrawn} />
      )}
      {((face && 'text' in face) || (!face && missing)) && (
        <span className="artifact-tile-text">
          <strong>{brief.title}</strong>
          {face && 'text' in face ? face.text : brief.summary}
        </span>
      )}
    </span>
  );
}

/**
 * An artifact a thread made, as its card in the conversation: a likeness of the page, its name,
 * which version it is now, and Open beside the chat. Opened, the card says so; pressed again,
 * the pane closes. A plan's card also says where it stands, with its Build button.
 */
export const ArtifactCard = memo(function ArtifactCard({
  item,
  thread,
}: {
  item: Item;
  /** The conversation the card is in, which the artifact opens beside. */
  thread: Thread;
}) {
  const made = useMemo(() => madeDocument(item), [item]);
  // No id starts with a space, so a card without one finds nothing.
  const listed = usePlanReference(made?.id ?? ' ');
  const open = useBeside(thread.id) === made?.id;
  const download = useRef<HTMLButtonElement>(null);
  const owner = useApp((state) =>
    state.threads.find((each) => each.id === (listed?.threadId ?? item.threadId)),
  );
  if (!made) return null;
  // Until the library lists it, the card shows what the call that made it said.
  const brief: PlanSummary = listed ?? {
    id: made.id,
    threadId: item.threadId,
    kind: made.kind,
    title: made.title,
    summary: made.summary,
    revision: 1,
    at: item.at ?? '',
  };
  const meta = [
    made.kind === 'plan' ? 'Plan' : 'Artifact',
    `version ${brief.revision}`,
    brief.at ? whenOf(brief.at) : '',
  ].filter(Boolean);
  return (
    <div className={`ac${open ? ' is-open' : ''}`}>
      <button
        className="ac-b"
        type="button"
        aria-pressed={open}
        onClick={() => toggleBeside(thread.id, made.id)}
      >
        <span className="ac-pic">
          <Likeness brief={brief} width={116} />
        </span>
        <span className="ac-t">
          <b>{brief.title}</b>
          <small>{meta.join(' · ')}</small>
          <span className="ac-go">
            <Icon name={open ? 'check' : 'columns'} size={13} stroke={open ? 2.4 : 1.75} />
            Open beside the chat
          </span>
        </span>
      </button>
      <button
        ref={download}
        className="sq-btn sm"
        type="button"
        aria-label={`Download ${brief.title}`}
        title="Download"
        onClick={() =>
          void downloadBrief(brief, download.current, (error) => report(error, brief.threadId))
        }
      >
        <Icon name="download" size={14} />
      </button>
      {/* A plan builds from its card: the thread that wrote it says "Click Build". */}
      {listed && <PlanBuild plan={listed} owner={owner} bar />}
    </div>
  );
});
