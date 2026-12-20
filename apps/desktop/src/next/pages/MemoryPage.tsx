import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { listen } from '@tauri-apps/api/event';
import { act } from '../../api';
import { DaemonCapabilities } from '../../hooks';
import { MEMORY_KINDS, purgeFamily, useRequestId } from '../../Memory';
import { reportUnscoped } from '../../report';
import { fetchWhenSubscribed } from '../../subscribed';
import type {
  MemoryJournal,
  MemoryJournalEntry,
  MemoryKind,
  MemoryList,
  MemoryNote,
  MemoryOp,
  MemoryUsage,
  Warp,
} from '../../types';
import { setConfig } from '../data/actions';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { Row, Select, Switch } from '../settings/parts';

type View = 'folders' | 'projects' | 'timeline';

export const KIND_WORD: Record<MemoryKind, string> = {
  rule: 'Rule',
  fact: 'Fact',
  procedure: 'Procedure',
  preference: 'Preference',
  correction: 'Correction',
  reference: 'Reference',
};

const words = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '').trim() ||
  'River Pilot refused it';

/** Where a memory applies, in the user's words: everywhere, a repository, or a project. */
export function scopeWords(scope: string, warps: readonly Warp[]): string {
  if (scope === 'global') return 'Everywhere';
  if (scope.startsWith('repo:')) {
    // A repository is named by its folder: `/…/name/.git` or a remote's `…/name.git`.
    const repo = scope
      .slice(5)
      .replace(/\/+$/, '')
      .replace(/\/\.git$/, '')
      .replace(/\.git$/, '');
    return (
      repo
        .split(/[/\\:]/)
        .filter(Boolean)
        .at(-1) ?? repo
    );
  }
  if (scope.startsWith('warp:')) {
    const id = scope.slice(5);
    return warps.find((warp) => warp.id === id)?.name ?? 'A project';
  }
  return scope;
}

/** A memory's short name: its title, else its first line. */
export const nameOf = (note: MemoryNote) => note.title?.trim() || note.text.split('\n')[0];

const when = (at: string) => {
  const date = new Date(at);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today, ${time}`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
};
const clock = (hour: number) =>
  new Date(2000, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** What memory holds, kept current by `river-pilot-memory`; the newest read wins. */
function useMemoryList(wanted = true) {
  const [list, setList] = useState<MemoryList>();
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const load = useCallback(() => {
    const mine = ++request.current;
    void act<MemoryList>({ action: 'memory', op: { op: 'list' } }).then(
      (data) => {
        if (mine !== request.current) return;
        setList(data);
        setFailed(false);
      },
      (error: unknown) => {
        if (mine !== request.current) return;
        console.debug('Memory list', error);
        setFailed(true);
      },
    );
  }, []);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    const stop = listen('river-pilot-memory', load);
    const resync = listen('river-pilot-resync', load);
    fetchWhenSubscribed([stop, resync], load, () => active);
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
      void resync.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [load, wanted]);
  return { list, failed, load };
}

const NO_NOTES: ReadonlyMap<string, MemoryNote> = new Map();

/** What memory holds now, by id, read only while `wanted`: Needs you reads what its cards ask about. */
export function useMemoryNotes(wanted: boolean): ReadonlyMap<string, MemoryNote> {
  const { list } = useMemoryList(wanted);
  return useMemo(
    () => (wanted && list ? new Map(list.notes.map((note) => [note.id, note])) : NO_NOTES),
    [list, wanted],
  );
}

/** How memories are used and when the memory agent last dreamed; only from a daemon that keeps it. */
function useMemoryUsage(known: boolean) {
  const [usage, setUsage] = useState<MemoryUsage>();
  useEffect(() => {
    if (!known) return;
    let active = true;
    const load = () =>
      void act<MemoryUsage>({ action: 'memory', op: { op: 'usage' } }).then(
        (data) => active && setUsage(data),
        (error: unknown) => console.debug('Memory usage', error),
      );
    const stop = listen('river-pilot-memory', load);
    fetchWhenSubscribed([stop], load, () => active);
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [known]);
  return known ? usage : undefined;
}

/** The memories waiting on the user, for the Chief's tab. */
export function useMemoryWaiting(): number {
  const { list } = useMemoryList();
  return list?.notes.filter((note) => note.status === 'candidate').length ?? 0;
}

/**
 * The Chief's Memory tab: what every thread remembers, by folder or by
 * project, or as a timeline of who changed what. A memory opens beside the
 * list with where it applies and where it came from; the user edits its
 * words, retires or purges it, keeps or declines one waiting for them, and
 * remembers something new.
 */
export function MemoryPage({
  memory,
}: {
  /** The memory to open, as a Needs-you card links it. */ memory?: string;
}) {
  const config = useApp((state) => state.config);
  const threads = useApp((state) => state.threads);
  const warps = useApp((state) => state.warps);
  const needs = useApp((state) => state.needsHuman);
  const capabilities = useContext(DaemonCapabilities);
  const filing = capabilities.includes('memory_agent');
  const { list, failed, load } = useMemoryList();
  const usage = useMemoryUsage(capabilities.includes('memory_usage'));
  const [view, setView] = useState<View>('folders');
  const [chosen, setChosen] = useState(memory);
  const [adding, setAdding] = useState(false);
  const [learning, setLearning] = useState(false);
  const [retired, setRetired] = useState(false);
  const [query, setQuery] = useState('');
  // A link to one memory opens it, wherever the tab was.
  const [linked, setLinked] = useState(memory);
  if (memory !== linked) {
    setLinked(memory);
    if (memory) {
      setChosen(memory);
      setAdding(false);
      if (view === 'timeline') setView('folders');
    }
  }
  const shownView: View = filing ? view : 'projects';
  const enabled = config.memory?.enabled ?? false;

  if (!config.memory)
    return (
      <div className="th-body">
        <div className="th-col page-col">
          <p className="day-empty">
            This computer’s River Pilot keeps no memory yet. Update River Pilot to use it.
          </p>
        </div>
      </div>
    );
  if (!list)
    return (
      <div className="th-body">
        <div className="th-col page-col">
          {failed ? (
            <div className="day-empty">
              <p>Couldn’t read Memory just now.</p>
              <button className="btn sm ring" type="button" onClick={load}>
                Try again
              </button>
            </div>
          ) : (
            <p className="day-empty" aria-busy="true">
              <span className="spin sm" aria-hidden="true" /> Opening Memory…
            </p>
          )}
        </div>
      </div>
    );

  const notes = list.notes;
  const live = notes.filter((note) => note.status !== 'retired');
  const inUse = live.filter((note) => note.status === 'verified').length;
  const shown = retired ? notes : live;
  const keyOf = (note: MemoryNote) =>
    shownView === 'projects' ? note.scope : note.path?.trim() || '';
  const titleOf = (id: string) => threads.find((thread) => thread.id === id)?.title;
  const at = (iso: string) =>
    new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const hour = new Date().getHours();
  const next =
    usage?.dreamHours?.length && config.memory.inference.enabled
      ? (usage.dreamHours.find((each) => each > hour) ?? usage.dreamHours[0])
      : undefined;
  const learnLine = usage?.lastDream
    ? `Last learned ${at(usage.lastDream.at)}${next !== undefined ? ` · next at ${clock(next)}` : ''}`
    : next !== undefined
      ? `Learns next at ${clock(next)}`
      : '';

  // The search reads a memory's name, words, folder and where it applies.
  const needle = query.trim().toLowerCase();
  const found = needle
    ? shown.filter((note) =>
        [nameOf(note), note.text, note.path ?? '', scopeWords(note.scope, warps)].some((each) =>
          each.toLowerCase().includes(needle),
        ),
      )
    : shown;
  // What waits for the user leads the list, wherever it is filed.
  const waitingNotes = found.filter((note) => note.status === 'candidate');
  const filed = found.filter((note) => note.status !== 'candidate');
  const groups = [...new Set(filed.map(keyOf))].sort((a, b) =>
    shownView === 'projects'
      ? a === 'global'
        ? -1
        : b === 'global'
          ? 1
          : scopeWords(a, warps).localeCompare(scopeWords(b, warps))
      : a === ''
        ? 1
        : b === ''
          ? -1
          : a.localeCompare(b),
  );
  const sections: { key: string; name: string; notes: MemoryNote[] }[] = [
    ...(waitingNotes.length
      ? [{ key: ' waiting', name: 'Waiting for you', notes: waitingNotes }]
      : []),
    ...groups.map((group) => ({
      key: group,
      name:
        shownView === 'projects'
          ? scopeWords(group, warps)
          : group.replaceAll('/', ' · ') || 'Not filed',
      notes: filed.filter((note) => keyOf(note) === group),
    })),
  ];
  // With nothing chosen, the first memory as the list shows it opens.
  const first = sections[0]?.notes[0];
  const open = notes.find((note) => note.id === chosen) ?? (adding ? undefined : first);
  // Under each name, what the list's grouping doesn't already say.
  const subOf = (note: MemoryNote) =>
    [
      shownView === 'projects' ? '' : scopeWords(note.scope, warps),
      KIND_WORD[note.kind],
      shownView === 'projects' && filing ? note.path?.replaceAll('/', ' · ') : '',
    ]
      .filter(Boolean)
      .join(' · ');
  const head = (
    <header className="mem-h">
      <div>
        <b>
          {inUse} {inUse === 1 ? 'memory' : 'memories'} in use
        </b>
        <small>{learnLine || 'Threads see what applies to them on their next step.'}</small>
      </div>
      {filing && (
        <div className="seg" role="group" aria-label="Arrange memories">
          {(
            [
              ['folders', 'Folders'],
              ['projects', 'Projects'],
              ['timeline', 'Timeline'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              className={shownView === key ? 'is-on' : ''}
              type="button"
              aria-pressed={shownView === key}
              onClick={() => setView(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <button
        className="btn sm ring"
        type="button"
        onClick={() => {
          setAdding(true);
          setChosen(undefined);
          if (shownView === 'timeline') setView('folders');
        }}
      >
        <Icon name="plus" size={14} stroke={2} />
        Remember something
      </button>
      <button
        className="btn sm ghost mem-ico"
        type="button"
        aria-label="How it learns"
        title="How it learns"
        onClick={() => setLearning(true)}
      >
        <Icon name="sliders" size={16} />
      </button>
    </header>
  );
  return (
    <div className="mem-page">
      {head}
      {!enabled && (
        <div className="mem-off" role="status">
          <span>
            Memory is off. Threads see none of it, and everything here is kept until you turn it on
            again.
          </span>
          <button
            className="btn sm pri"
            type="button"
            onClick={() => void setConfig({ memory: { enabled: true } }).catch(reportUnscoped)}
          >
            Turn Memory on
          </button>
        </div>
      )}
      {shownView === 'timeline' ? (
        <Timeline
          notes={notes}
          titleOf={titleOf}
          revert={capabilities.includes('memory_autonomy')}
          open={(id) => {
            setChosen(id);
            setAdding(false);
            setView('folders');
            if (notes.find((note) => note.id === id)?.status === 'retired') setRetired(true);
          }}
        />
      ) : (
        <div className="mem-wrap">
          <nav className="mem-list" aria-label="Memories">
            {shown.length > 0 && (
              <label className={`set-q mem-q${query ? ' is-on' : ''}`}>
                <Icon name="search" size={15} />
                <input
                  type="search"
                  value={query}
                  placeholder="Find a memory"
                  aria-label="Find a memory"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query) {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuery('');
                    }
                  }}
                />
              </label>
            )}
            {!shown.length ? (
              <p className="mem-none">
                Nothing remembered yet. Select words in a conversation and press Remember, or
                remember something here.
              </p>
            ) : (
              !found.length && (
                <p className="mem-none">
                  No memory mentions “{query.trim()}”.{' '}
                  <button className="link" type="button" onClick={() => setQuery('')}>
                    Clear the search
                  </button>
                </p>
              )
            )}
            {sections.map((section) => (
              <section
                className={`mg${section.key === ' waiting' ? ' is-wait' : ''}`}
                key={section.key}
                aria-label={section.name}
              >
                <h4 className="mg-h">
                  {shownView === 'projects' && section.key !== ' waiting' && (
                    <Icon
                      name={
                        section.key === 'global'
                          ? 'globe'
                          : section.key.startsWith('repo:')
                            ? 'repo'
                            : 'folder'
                      }
                      size={13}
                    />
                  )}
                  <span className="mg-t">{section.name}</span>
                  {section.notes.length > 1 && <span className="mg-n">{section.notes.length}</span>}
                </h4>
                {section.notes.map((note) => (
                  <button
                    key={note.id}
                    className={`mi${open?.id === note.id ? ' is-on' : ''}${
                      note.status === 'retired' ? ' is-off' : ''
                    }`}
                    type="button"
                    aria-current={open?.id === note.id ? 'true' : undefined}
                    onClick={() => {
                      setChosen(note.id);
                      setAdding(false);
                    }}
                  >
                    <span className="mi-t">{nameOf(note)}</span>
                    <span className="mi-s">
                      {note.status === 'candidate' && (
                        <i className="pdot is-wait" aria-label="Waiting for you" />
                      )}
                      {note.status === 'retired' ? `Retired · ${subOf(note)}` : subOf(note)}
                    </span>
                  </button>
                ))}
              </section>
            ))}
            {notes.length > live.length && (
              <button
                className="link mem-retired"
                type="button"
                onClick={() => setRetired((now) => !now)}
              >
                {retired ? 'Hide retired memories' : `Show ${notes.length - live.length} retired`}
              </button>
            )}
          </nav>
          {adding ? (
            <Remember
              enabled={enabled}
              scopes={scopesOf(notes, warps)}
              warps={warps}
              done={(note) => {
                setAdding(false);
                if (note) setChosen(note.id);
              }}
            />
          ) : open ? (
            <Detail
              key={open.id}
              note={open}
              all={notes}
              warps={warps}
              filing={filing}
              titleOf={titleOf}
              need={
                needs.find((need) => need.memory === open.id && !need.dismissed)?.id ?? undefined
              }
              confirmable={capabilities.includes('memory_confirm')}
              opened={setChosen}
            />
          ) : (
            <div className="md">
              <p className="mem-none md-none">
                Open a memory to see where it applies and where it came from.
              </p>
            </div>
          )}
        </div>
      )}
      {learning && <HowItLearns close={() => setLearning(false)} />}
    </div>
  );
}
/** Where a memory can apply: everywhere, every project, and each place memories already name. */
function scopesOf(notes: readonly MemoryNote[], warps: readonly Warp[], also?: string): string[] {
  return [
    ...new Set([
      'global',
      ...warps.map((warp) => `warp:${warp.id}`),
      ...notes.map((note) => note.scope),
      ...(also ? [also] : []),
    ]),
  ];
}

/** Runs a memory change; the saved note, `true` for one without, or the refusal in words. */
async function change(op: MemoryOp): Promise<MemoryNote | true | { refused: string }> {
  try {
    const saved = await act<MemoryNote | undefined>({ action: 'memory', op });
    return saved?.id ? saved : true;
  } catch (error) {
    return { refused: words(error) };
  }
}

function Detail({
  note,
  all,
  warps,
  filing,
  titleOf,
  need,
  confirmable,
  opened,
}: {
  note: MemoryNote;
  all: readonly MemoryNote[];
  warps: readonly Warp[];
  filing: boolean;
  titleOf(id: string): string | undefined;
  /** The Needs-you card that asks about this memory, if one does. */
  need?: string;
  confirmable: boolean;
  opened(id: string): void;
}) {
  const [editing, setEditing] = useState(false);
  const [purging, setPurging] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [refused, setRefused] = useState('');
  const confirmRequest = useRequestId(`${note.id}:${note.revision}`);
  const run = (label: string, op: MemoryOp, after?: (saved: MemoryNote | true) => void) => {
    setBusy(label);
    setRefused('');
    void change(op).then((result) => {
      setBusy(undefined);
      if (typeof result === 'object' && 'refused' in result) setRefused(result.refused);
      else after?.(result);
    });
  };
  const said = note.class === 'directive';
  const source = note.author.thread;
  const state =
    note.status === 'candidate'
      ? (['warn', 'Waiting for you'] as const)
      : note.status === 'pending'
        ? (['warn', 'Held back'] as const)
        : note.status === 'retired'
          ? (['', 'Retired'] as const)
          : (['ok', 'In use'] as const);
  const family = purgeFamily(note, all).filter((other) => other.id !== note.id);

  if (editing)
    return (
      <EditForm
        note={note}
        scopes={scopesOf(all, warps, note.scope)}
        warps={warps}
        filing={filing}
        done={() => setEditing(false)}
      />
    );
  const from =
    note.author.who === 'human' ? (
      'You'
    ) : note.author.who === 'external' ? (
      'Written outside River Pilot'
    ) : source ? (
      <button
        className="link md-from"
        type="button"
        onClick={() => go({ page: 'thread', id: source })}
      >
        {titleOf(source) ?? 'A thread'}
      </button>
    ) : (
      'A thread'
    );
  const candidate = note.status === 'candidate';
  return (
    <div className="md">
      <div className="md-bar">
        <p className="md-top">
          <span className={`md-st ${state[0]}`}>
            <i aria-hidden="true" />
            {state[1]}
          </span>
          <span className="md-st">{said ? 'You said' : 'Learned'}</span>
        </p>
        {!purging && (
          <div className="md-acts">
            {note.status === 'verified' || note.status === 'pending' ? (
              <>
                <button className="btn sm ring" type="button" onClick={() => setEditing(true)}>
                  <Icon name="pencil" size={14} />
                  Edit
                </button>
                <button
                  className="btn sm ghost"
                  type="button"
                  disabled={!!busy}
                  onClick={() =>
                    run('retire', { op: 'invalidate', id: note.id, revision: note.revision })
                  }
                >
                  <Icon name="archive" size={14} />
                  {busy === 'retire' ? 'Retiring…' : 'Retire'}
                </button>
              </>
            ) : null}
            <button
              className="btn sm ghost md-purge"
              type="button"
              onClick={() => {
                setRefused('');
                setPurging(true);
              }}
            >
              <Icon name="trash" size={14} />
              Purge…
            </button>
          </div>
        )}
      </div>
      {purging && (
        <div className="md-ask is-bad">
          <div>
            <b>Purge this memory?</b>
            <small>
              Its words leave every memory record. Copies already in conversations stay.
              {family.length > 0 &&
                ` It takes ${family.length === 1 ? 'the memory' : `the ${family.length} memories`} it replaced or that replaced it too: ${family
                  .map((other) => `“${nameOf(other)}”`)
                  .join(', ')}.`}
              {refused && <span className="set-err">Couldn’t purge it: {refused}</span>}
            </small>
          </div>
          <span className="md-ask-btns">
            <button
              className="btn sm ghost"
              type="button"
              autoFocus
              disabled={!!busy}
              onClick={() => setPurging(false)}
            >
              Cancel
            </button>
            <button
              className="btn sm pri danger"
              type="button"
              disabled={!!busy}
              onClick={() =>
                run('purge', {
                  op: 'purge',
                  id: note.id,
                  also: family.map((other) => other.id),
                })
              }
            >
              {busy === 'purge' ? 'Purging…' : 'Purge'}
            </button>
          </span>
        </div>
      )}
      {candidate && !purging && (
        <div className="md-ask">
          <div>
            <b>{need ? 'Asked in Needs you' : 'Keep this memory?'}</b>
            <small>
              Proposed from what a thread did. Kept, it becomes yours, and every thread it applies
              to sees it.
            </small>
          </div>
          <span className="md-ask-btns">
            {need ? (
              <button
                className="btn sm pri"
                type="button"
                onClick={() => go({ page: 'needs', id: need })}
              >
                Decide in Needs you
              </button>
            ) : (
              <>
                <button
                  className="btn sm ghost"
                  type="button"
                  disabled={!!busy}
                  onClick={() =>
                    run('decline', { op: 'invalidate', id: note.id, revision: note.revision })
                  }
                >
                  {busy === 'decline' ? 'Declining…' : 'Don’t keep it'}
                </button>
                {confirmable && note.author.who !== 'external' && (
                  <button
                    className="btn sm pri"
                    type="button"
                    disabled={!!busy}
                    onClick={() =>
                      run(
                        'keep',
                        {
                          op: 'promote',
                          id: note.id,
                          revision: note.revision,
                          request: confirmRequest,
                        },
                        (saved) => typeof saved === 'object' && opened(saved.id),
                      )
                    }
                  >
                    {busy === 'keep' ? 'Keeping…' : 'Keep it'}
                  </button>
                )}
              </>
            )}
          </span>
        </div>
      )}
      {refused && !purging && <p className="set-err md-err">Couldn’t change it: {refused}</p>}
      {note.title && <h2 className="md-title">{note.title}</h2>}
      <p className={`mem-words lg${note.title ? '' : ' is-bare'}`}>{note.text}</p>
      {note.status === 'pending' && (
        <p className="md-note is-warn">
          Over memory’s limit, so no thread sees it yet. Retire or shorten other memories to make
          room.
        </p>
      )}
      <dl className="md-dl">
        <div>
          <dt>Applies to</dt>
          <dd>{scopeWords(note.scope, warps)}</dd>
        </div>
        <div>
          <dt>Kind</dt>
          <dd>{KIND_WORD[note.kind]}</dd>
        </div>
        {filing && (
          <div>
            <dt>Folder</dt>
            <dd>{note.path?.replaceAll('/', ' · ') || 'Not filed'}</dd>
          </div>
        )}
        <div>
          <dt>{said ? 'Said' : 'From'}</dt>
          <dd>
            {from}
            <span className="md-when"> · {when(note.recordedAt)}</span>
          </dd>
        </div>
      </dl>
      <p className="md-note">
        {said
          ? 'Your words. No thread can reword, re-scope or delete them.'
          : 'Learned, not said. A thread sees it under “Verified notes”, apart from what you said.'}
      </p>
    </div>
  );
}

/** Where a memory applies and what kind it is, as two selects. */
function Reach({
  scope,
  kind,
  scopes,
  warps,
  onChange,
}: {
  scope: string;
  kind: MemoryKind;
  scopes: readonly string[];
  warps: readonly Warp[];
  onChange(scope: string, kind: MemoryKind): void;
}) {
  return (
    <div className="mem-fields">
      <label>
        <span>Applies to</span>
        <Select
          label="Applies to"
          value={scope}
          options={scopes.map((each) => [each, scopeWords(each, warps)] as const)}
          onChange={(next) => onChange(next, kind)}
        />
      </label>
      <label>
        <span>Kind</span>
        <Select
          label="Kind"
          value={kind}
          options={MEMORY_KINDS.map((each) => [each, KIND_WORD[each]] as const)}
          onChange={(next) => onChange(scope, next)}
        />
      </label>
    </div>
  );
}

function EditForm({
  note,
  scopes,
  warps,
  filing,
  done,
}: {
  note: MemoryNote;
  scopes: readonly string[];
  warps: readonly Warp[];
  filing: boolean;
  done(): void;
}) {
  const [draft, setDraft] = useState({
    text: note.text,
    scope: note.scope,
    kind: note.kind,
    path: note.path ?? '',
    title: note.title ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState('');
  return (
    <form
      className="md mem-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || !draft.text.trim()) return;
        setSaving(true);
        setRefused('');
        void change({
          op: 'edit',
          id: note.id,
          revision: note.revision,
          text: draft.text,
          scope: draft.scope,
          kind: draft.kind,
          ...(filing ? { path: draft.path.trim(), title: draft.title.trim() } : {}),
        }).then((result) => {
          setSaving(false);
          if (typeof result === 'object' && 'refused' in result) setRefused(result.refused);
          else done();
        });
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          done();
        }
      }}
    >
      <h3 className="md-title">Edit this memory</h3>
      <textarea
        autoFocus
        aria-label="Memory words"
        rows={4}
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      <Reach
        scope={draft.scope}
        kind={draft.kind}
        scopes={scopes}
        warps={warps}
        onChange={(scope, kind) => setDraft({ ...draft, scope, kind })}
      />
      {filing && (
        <div className="mem-fields">
          <label>
            <span>Title</span>
            <input
              className="mem-input"
              value={draft.title}
              placeholder="A short name"
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
          </label>
          <label>
            <span>Folder</span>
            <input
              className="mem-input"
              value={draft.path}
              placeholder="Topic/subtopic"
              onChange={(event) => setDraft({ ...draft, path: event.target.value })}
            />
          </label>
        </div>
      )}
      {refused && <p className="set-err md-err">Couldn’t save it: {refused}</p>}
      <div className="md-acts">
        <button className="btn sm pri" type="submit" disabled={saving || !draft.text.trim()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button className="btn sm ghost" type="button" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Remembering something new, in the user's own words: a directive every thread in reach sees. */
function Remember({
  enabled,
  scopes,
  warps,
  done,
}: {
  enabled: boolean;
  scopes: readonly string[];
  warps: readonly Warp[];
  done(note?: MemoryNote): void;
}) {
  const [draft, setDraft] = useState<{ text: string; scope: string; kind: MemoryKind }>({
    text: '',
    scope: 'global',
    kind: 'rule',
  });
  // The approval's own id, kept while the draft is unchanged: a retry after
  // a lost answer gets the memory already recorded, not a second one.
  const request = useRequestId(draft);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState('');
  return (
    <form
      className="md mem-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || !draft.text.trim()) return;
        setSaving(true);
        setRefused('');
        void change({
          op: 'approve',
          request,
          text: draft.text.trim(),
          scope: draft.scope,
          kind: draft.kind,
        }).then((result) => {
          setSaving(false);
          if (typeof result === 'object' && 'refused' in result) setRefused(result.refused);
          else done(typeof result === 'object' ? result : undefined);
        });
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          done();
        }
      }}
    >
      <h3 className="md-title">Remember something</h3>
      <p className="md-note">
        Your exact words. Every thread it applies to sees them on its next step, and no thread can
        change them.
      </p>
      <textarea
        autoFocus
        aria-label="What to remember"
        rows={4}
        placeholder="Never point a test at my real database."
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      <Reach
        scope={draft.scope}
        kind={draft.kind}
        scopes={scopes}
        warps={warps}
        onChange={(scope, kind) => setDraft({ ...draft, scope, kind })}
      />
      {!enabled && <p className="md-note">Memory is off: it’s kept, and threads see it once on.</p>}
      {refused && <p className="set-err md-err">Couldn’t remember it: {refused}</p>}
      <div className="md-acts">
        <button className="btn sm pri" type="submit" disabled={saving || !draft.text.trim()}>
          {saving ? 'Remembering…' : 'Remember'}
        </button>
        <button className="btn sm ghost" type="button" onClick={() => done()}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The three switches for how Memory learns, as in Settings › Agents. */
function HowItLearns({ close }: { close(): void }) {
  const config = useApp((state) => state.config);
  const memory = config.memory!;
  const autonomy = useContext(DaemonCapabilities).includes('memory_autonomy');
  const save = (patch: Record<string, unknown>) => void setConfig(patch).catch(reportUnscoped);
  return (
    <Sheet
      title="How Memory learns"
      about="What you say is kept as you said it. Anything learned waits for your click unless you let Memory decide."
      close={close}
    >
      <div className="mem-learn">
        <Row
          id="memOn"
          title="Memory"
          about="Threads read the memories that apply to them, apart from their instructions."
        >
          <Switch
            on={memory.enabled}
            label="Memory"
            onChange={(enabled) => save({ memory: { enabled } })}
          />
        </Row>
        <Row
          id="memLearn"
          title="Learn from conversations"
          about="It reads the day’s threads and proposes what a later one would need."
        >
          <Switch
            on={memory.inference.enabled}
            label="Learn from conversations"
            onChange={(enabled) => save({ memory: { inference: { enabled } } })}
          />
        </Row>
        {autonomy && (
          <Row
            id="memAuto"
            title="Let Memory decide"
            about="Off, it proposes and you confirm. On, it can reword and retire, and every change stays yours to take back in the timeline."
          >
            <Switch
              on={!!config.memoryAgent?.autonomous}
              label="Let Memory decide"
              onChange={(autonomous) => save({ memoryAgent: { autonomous } })}
            />
          </Row>
        )}
      </div>
      <footer className="sh-f">
        <span />
        <button className="btn pri" type="button" data-first onClick={close}>
          Done
        </button>
      </footer>
    </Sheet>
  );
}

const VERB: Record<string, string> = {
  create: 'remembered',
  edit: 'changed',
  invalidate: 'retired',
  purge: 'purged',
  import: 'brought in',
};

/** Who changed memory, what, and when: newest first, with Take back for the memory agent's own. */
function Timeline({
  notes,
  titleOf,
  revert,
  open,
}: {
  notes: readonly MemoryNote[];
  titleOf(id: string): string | undefined;
  revert: boolean;
  open(id: string): void;
}) {
  const [journal, setJournal] = useState<MemoryJournal>();
  const [loading, setLoading] = useState(false);
  const [taking, setTaking] = useState<ReadonlySet<string>>(new Set());
  const request = useRef(0);
  const load = useCallback((before?: string) => {
    const mine = ++request.current;
    setLoading(true);
    void act<MemoryJournal>({ action: 'memory', op: { op: 'journal', limit: 100, before } })
      .then((page) => {
        if (mine !== request.current) return;
        setJournal((current) =>
          before && current ? { ...page, entries: [...current.entries, ...page.entries] } : page,
        );
      })
      .catch(reportUnscoped)
      .finally(() => {
        if (mine === request.current) setLoading(false);
      });
  }, []);
  useEffect(() => {
    let active = true;
    const stop = listen('river-pilot-memory', () => load());
    fetchWhenSubscribed(
      [stop],
      () => load(),
      () => active,
    );
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [load]);
  if (!journal)
    return (
      <div className="th-body">
        <p className="day-empty" aria-busy="true">
          <span className="spin sm" aria-hidden="true" /> Reading the timeline…
        </p>
      </div>
    );
  const who = (entry: MemoryJournalEntry): ReactNode =>
    entry.actor.kind === 'human'
      ? 'You'
      : entry.actor.kind === 'system'
        ? 'River Pilot'
        : entry.actor.kind === 'dreamer'
          ? 'Memory'
          : (titleOf(entry.actor.thread) ?? 'A thread');
  const verb = (entry: MemoryJournalEntry) =>
    entry.op === 'create' && entry.after?.status === 'candidate'
      ? 'proposed'
      : (VERB[entry.op] ?? entry.op);
  const label = (entry: MemoryJournalEntry) => {
    const note = notes.find((each) => each.id === entry.note);
    if (note) return nameOf(note);
    return entry.after?.text ?? entry.before?.text ?? 'A purged memory';
  };
  return (
    <div className="th-body">
      <ol className="tl">
        {!journal.entries.length && <li className="mem-none">Nothing has happened yet.</li>}
        {journal.entries.map((entry) => {
          const known = notes.some((note) => note.id === entry.note);
          const status = notes.find((note) => note.id === entry.note)?.status;
          return (
            <li key={entry.id}>
              <time dateTime={entry.at}>{when(entry.at)}</time>
              <div>
                <span>
                  <b>{who(entry)}</b> {verb(entry)}
                  {entry.reason && <> · {entry.reason}</>}
                </span>
                <p>
                  {known ? (
                    <button className="link tl-open" type="button" onClick={() => open(entry.note)}>
                      {entry.purged ? 'Its words were purged' : label(entry)}
                    </button>
                  ) : entry.purged ? (
                    'Its words were purged'
                  ) : (
                    label(entry)
                  )}
                </p>
              </div>
              {revert && entry.revertible ? (
                <button
                  className="btn sm ring"
                  type="button"
                  disabled={taking.has(entry.id)}
                  onClick={() => {
                    setTaking((now) => new Set(now).add(entry.id));
                    void act({ action: 'memory', op: { op: 'revert', entry: entry.id } })
                      .catch(reportUnscoped)
                      .finally(() =>
                        setTaking((now) => {
                          const next = new Set(now);
                          next.delete(entry.id);
                          return next;
                        }),
                      );
                  }}
                >
                  {taking.has(entry.id) ? 'Taking back…' : 'Take back'}
                </button>
              ) : status === 'candidate' && entry.op === 'create' ? (
                <span className="badge warn">Waiting for you</span>
              ) : (
                <span />
              )}
            </li>
          );
        })}
      </ol>
      {journal.more && (
        <div className="tl-more">
          <button
            className="btn sm ghost"
            type="button"
            disabled={loading}
            onClick={() => load(journal.entries.at(-1)?.id)}
          >
            {loading ? 'Reading…' : 'Earlier'}
          </button>
        </div>
      )}
    </div>
  );
}
