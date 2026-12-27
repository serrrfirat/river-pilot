import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { backend } from '../../api';
import { hostOf, isLocal, loadHosts, useHostDirectory, useHosts, type HostLink } from '../../hosts';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { useHostMark, type HostMark } from '../data/hostMarks';
import { machineOf, useMachines } from '../data/machines';
import { openSettings } from '../data/route';
import { Icon } from './icons';
import { since } from './time';

/**
 * Where a thread runs. A thread on this computer needs no mark in the sidebar: only one on
 * another computer wears that computer's mark, so the usual rows stay as they are. Each part is
 * read on its own, so a link's ping samples do not redraw every row.
 */
export interface Where {
  local: boolean;
  /** The id the computer's mark is kept under: its host id, `''` for this computer. */
  id: string;
  name: string;
  mark: HostMark;
  /** Its computer is linked but not answering, or not linked to this one at all. */
  down: boolean;
  /** Its computer is a cloud machine at rest, or on its way back: what is sent there wakes it. */
  rests?: 'asleep' | 'waking';
}

export function useWhere(thread: Pick<Thread, 'host'>): Where {
  const local = useHostDirectory((hosts) => isLocal(thread, hosts));
  const selfName = useHostDirectory((hosts) => hosts.self.name);
  const selfKnown = useHostDirectory((hosts) => !!hosts.self.id);
  const linkName = useHostDirectory((hosts) => hostOf(thread, hosts)?.name);
  const linkState = useHostDirectory((hosts) => hostOf(thread, hosts)?.state);
  const os = useHostDirectory((hosts) => hostOf(thread, hosts)?.daemon?.os);
  const id = local ? '' : (thread.host ?? '');
  const mark = useHostMark(id, os);
  const machine = useMachines((status) => machineOf(status, id || undefined)?.state);
  if (local) return { local, id, name: selfName || 'This computer', mark, down: false };
  const name = linkName ?? id.slice(0, 8);
  if (machine === 'asleep' || machine === 'sleeping')
    return { local, id, name, mark, down: false, rests: 'asleep' };
  if (machine === 'waking') return { local, id, name, mark, down: false, rests: 'waking' };
  const down = linkState ? linkState !== 'connected' && linkState !== 'connecting' : selfKnown;
  return { local, id, name, mark, down };
}

/** What a computer that can't be read right now is doing, after its name. */
const awayWords = ({ down, rests }: Where) =>
  down ? ', which isn’t answering' : rests === 'asleep' ? ', asleep' : rests ? ', waking' : '';

/** The mark at the end of a sidebar row, for a thread on another computer only. */
export function RowHost({ where }: { where: Where }) {
  if (where.local) return null;
  return (
    <span
      className={`tr-host${where.down ? ' is-down' : ''}`}
      title={`On ${where.name}${awayWords(where)}`}
      aria-hidden="true"
    >
      <Icon name={where.mark} size={13} stroke={1.9} />
    </span>
  );
}

/** How a row says where it runs, for its label: nothing on this computer. */
export function whereWords(where: Where): string {
  if (where.local) return '';
  return `. On ${where.name}${awayWords(where)}`;
}

const OS: Record<string, string> = { macos: 'macOS', linux: 'Linux', windows: 'Windows' };

/** How the link to a computer runs, in a few words. */
export function linkLine(link: HostLink | null): string {
  if (!link) return 'Not linked to this computer';
  const ms = link.rttMs !== undefined ? ` · answers in ${Math.round(link.rttMs)} ms` : '';
  switch (link.state) {
    case 'connected':
      if (link.inbound) return `It linked to this one${ms}`;
      if (link.transport === 'iroh') return `Iroh${link.irohPath ? `, ${link.irohPath}` : ''}${ms}`;
      if (link.transport === 'ssh_fallback') return `SSH, as Iroh couldn’t connect${ms}`;
      return `SSH${ms}`;
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return link.quietSince ? `Not answering since ${since(link.quietSince)}` : 'Not answering';
    case 'incompatible':
      return 'Needs River Pilot updated there';
  }
}

/**
 * The thread header's first word: the computer the thread runs on, always, so the answer is
 * one glance away. It opens to how that computer is linked and where the thread's files are.
 */
export function HeadHost({ thread, where }: { thread: Thread; where: Where }) {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const shut = useRef(false);
  const open = !!at;
  const close = (back = false) => {
    setAt(null);
    if (back) requestAnimationFrame(() => button.current?.focus());
  };
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (card.current?.contains(target)) return;
      shut.current = !!button.current?.contains(target);
      setAt(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setAt(null);
      requestAnimationFrame(() => button.current?.focus());
    };
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    const element = card.current;
    if (!at || !element) return;
    const box = element.getBoundingClientRect();
    const left = Math.max(8, Math.min(at.left, window.innerWidth - box.width - 8));
    const top = Math.max(8, Math.min(at.top, window.innerHeight - box.height - 8));
    if (left !== at.left || top !== at.top) setAt({ left, top });
  }, [at]);
  const toggle = () => {
    if (shut.current) {
      shut.current = false;
      return;
    }
    if (at) return close();
    const box = button.current?.getBoundingClientRect();
    if (box) setAt({ left: box.left - 8, top: box.bottom + 6 });
  };
  return (
    <>
      <button
        ref={button}
        className={`chip host-chip${where.local ? ' is-here' : ''}${where.down ? ' is-down' : ''}`}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Runs on ${where.name}${awayWords(where)}`}
        onClick={toggle}
      >
        <Icon name={where.mark} size={13} />
        <bdi>{where.name}</bdi>
        {where.rests && <span>{where.rests === 'asleep' ? 'asleep' : 'waking…'}</span>}
      </button>
      {at &&
        createPortal(
          <div
            ref={card}
            className="menu-pop host-pop is-at"
            role="dialog"
            aria-label="Where this thread runs"
            style={at}
          >
            <HostCard thread={thread} where={where} done={() => close(true)} />
          </div>,
          document.querySelector('.rp') ?? document.body,
        )}
    </>
  );
}

function HostCard({ thread, where, done }: { thread: Thread; where: Where; done(): void }) {
  // Read in full only while the card is open: the link's speed changes with each sample.
  const link = hostOf(thread, useHosts());
  const [busy, setBusy] = useState(false);
  const dialed = !!link && !link.inbound;
  const reconnect = () => {
    if (busy) return;
    setBusy(true);
    backend('reconnect_host', { host: where.name })
      .then(() => loadHosts())
      .catch(reportUnscoped)
      .finally(() => setBusy(false));
  };
  const os = link?.daemon?.os ? OS[link.daemon.os] : undefined;
  const files = thread.cwd ? (where.local ? thread.cwd : `${where.name}:${thread.cwd}`) : '';
  return (
    <>
      <div className="hp-h">
        <span className={`hp-i${where.down ? ' is-down' : ''}`}>
          <Icon name={where.mark} size={18} />
        </span>
        <div>
          <b>
            <bdi>{where.name}</bdi>
          </b>
          <small>
            {where.local
              ? 'This thread runs on this computer'
              : where.down
                ? 'Not answering. The thread may still be at work there, and its work shows up once it answers.'
                : where.rests
                  ? 'A cloud machine at rest. It wakes when you open or write to a thread there.'
                  : 'This thread runs on another computer'}
          </small>
        </div>
      </div>
      <dl className="hp-rows">
        {where.local ? (
          <div>
            <dt>Runs</dt>
            <dd>Here, beside this window</dd>
          </div>
        ) : (
          <>
            {os && (
              <div>
                <dt>System</dt>
                <dd>{os}</dd>
              </div>
            )}
            <div>
              <dt>Link</dt>
              <dd>
                {where.rests ? (where.rests === 'asleep' ? 'Asleep' : 'Waking…') : linkLine(link)}
              </dd>
            </div>
          </>
        )}
        {files && (
          <div>
            <dt>Its files</dt>
            <dd className="mono" title={files}>
              {files}
            </dd>
          </div>
        )}
      </dl>
      <div className="hp-acts">
        {where.down && dialed && link.state === 'reconnecting' && (
          <button className="btn sm ring" type="button" disabled={busy} onClick={reconnect}>
            <Icon name="refresh" size={14} />
            Reconnect
          </button>
        )}
        <button
          className="btn sm ghost"
          type="button"
          onClick={() => {
            done();
            openSettings('computers');
          }}
        >
          Computers
        </button>
      </div>
    </>
  );
}
