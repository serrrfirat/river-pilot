import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { workflow } from '../../api';
import { byProject } from '../../ImportRecent';
import { errorText, reportUnscoped } from '../../report';
import type { ImportCandidate } from '../../types';
import type { Project } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { shortPath } from '../ui/path';
import { Sheet } from '../ui/Sheet';
import { whenOf } from '../ui/time';

/** Sessions listed, and chosen, before "Show all". */
const FIRST = 12;

const TOOLS: Record<ImportCandidate['source'], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

type Progress = 'bringing' | 'brought' | 'failed';

let shown = false;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
  shown = next;
  listeners.forEach((listener) => listener());
};

/** Opens Bring your sessions over the screen: from ⌘K, the Chief's first screen, or Settings. */
export const openImport = () => set(true);

/** Where App keeps the sheet: open once `openImport` asks, until it closes. */
export function ImportHost({ projects }: { projects: readonly Project[] }) {
  const open = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => shown,
  );
  const close = () => {
    set(false);
    // What it brought over is no longer on offer.
    askAgain();
  };
  return open ? <ImportSheet projects={projects} close={close} /> : null;
}

/** Sessions on this computer not brought over yet: how many, from which tools, in how many projects. */
export interface ImportOffer {
  sessions: number;
  tools: string[];
  projects: number;
}

const OFFER_KEY = 'river-pilot-next-import-offer';
let offer: Promise<ImportOffer | null> | undefined;
let offered: ImportOffer | null | undefined;
const offerListeners = new Set<() => void>();
const offerChanged = () => offerListeners.forEach((listener) => listener());

function declined(): boolean {
  try {
    return localStorage.getItem(OFFER_KEY) === 'declined';
  } catch {
    return false;
  }
}

function askAgain() {
  offer = undefined;
  offered = undefined;
  offerChanged();
}

/** Asks the daemon once a window which sessions there are; nothing when it can't say. */
function readOffer(): Promise<ImportOffer | null> {
  offer ??= workflow<ImportCandidate[]>('', 'import_candidates', {}).then(
    (list) => {
      const waiting = list.filter((each) => each.source !== 'cursor' && !each.imported);
      offered = waiting.length
        ? {
            sessions: waiting.length,
            tools: [...new Set(waiting.map((each) => TOOLS[each.source]))].sort(),
            projects: byProject(waiting).filter((group) => group.name !== null).length,
          }
        : null;
      offerChanged();
      return offered;
    },
    (error: unknown) => {
      // Only an offer is lost: the sheet itself says what went wrong when opened.
      console.debug('import offer: listing sessions failed', error);
      offered = null;
      offerChanged();
      return null;
    },
  );
  return offer;
}

/**
 * The sessions to offer to bring over, the first time this computer opens the new app and until
 * the user brings them or says not now: `undefined` while asked, `null` for none to offer.
 */
export function useImportOffer(): ImportOffer | null | undefined {
  const value = useSyncExternalStore(
    (listener) => {
      offerListeners.add(listener);
      return () => void offerListeners.delete(listener);
    },
    () => (declined() ? null : offered),
  );
  useEffect(() => {
    if (!declined() && offered === undefined) void readOffer();
  }, [value]);
  return value;
}

/** "Not now": the offer stays away on this computer; ⌘K and Settings still bring sessions over. */
export function declineImportOffer() {
  try {
    localStorage.setItem(OFFER_KEY, 'declined');
  } catch {
    // Storage full or gone: the offer goes for this window.
    offered = null;
  }
  offerChanged();
}

/** Forgets what was offered, for tests. */
export function resetImportOfferForTest() {
  askAgain();
}

const folderOf = (cwd: string | null) => cwd?.split('/').filter(Boolean).pop() ?? '';

/**
 * Claude Code and Codex sessions on this computer, grouped by the project
 * each ran in, to bring over as threads: each keeps its whole history, in
 * the folder it ran in, in a project named as that tool named it. The newest
 * start chosen; a tick per project and per session changes that.
 */
export function ImportSheet({ projects, close }: { projects: readonly Project[]; close(): void }) {
  const run = useImportRun();
  const [over, setOver] = useState<ImportCandidate[]>();
  if (over) return <Brought sessions={over} projects={projects} close={close} />;
  const { found, unread, busy, failed } = run;
  return (
    <Sheet
      className="imp"
      title="Bring your sessions"
      about="From Claude Code and Codex on this computer, grouped by the project they ran in. Each comes over as a thread in that project, with its whole history."
      close={busy ? undefined : close}
    >
      <ImportList run={run} />
      <footer className="sh-f">
        <span>
          {failed && !busy
            ? 'Some didn’t come over. Try them again.'
            : found?.length
              ? 'Projects you don’t have yet are added for you.'
              : ''}
        </span>
        {!unread && (!found || found.length) ? (
          <>
            <button className="btn ghost" type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button
              className="btn pri"
              type="button"
              data-first
              disabled={!run.canBring}
              onClick={() =>
                void run.bringAll().then((brought) => {
                  if (brought) setOver(brought);
                })
              }
            >
              {busy && <span className="spin sm" aria-hidden="true" />}
              {bringLabel(run)}
            </button>
          </>
        ) : (
          <button className="btn ghost" type="button" onClick={close}>
            Close
          </button>
        )}
      </footer>
    </Sheet>
  );
}

const count = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

/** What Bring over says: how many are chosen, or how far a run is. */
export function bringLabel({ run, picked }: ImportRun): string {
  if (run) return `Bringing over ${Math.min(run.through + 1, run.total)} of ${run.total}…`;
  return picked.length ? `Bring over ${count(picked.length)}` : 'Bring over';
}

export type ImportRun = ReturnType<typeof useImportRun>;

/**
 * The sessions to bring over and the run that brings them, for the sheet and for the first
 * run's own step: the list, read as it opens and again on "Try again", the newest chosen, and
 * `bringAll`, which resolves the sessions it brought, or `null` when some failed and stay to try
 * again.
 */
export function useImportRun() {
  const [found, setFound] = useState<ImportCandidate[]>();
  const [unread, setUnread] = useState(false);
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [run, setRun] = useState<{ total: number; through: number }>();
  // One thread id a session, kept across tries: the daemon answers a repeat
  // with the thread the first made, so a lost answer never brings one twice.
  const threadIds = useRef(new Map<string, string>());

  // Each try reads the list again; the first as the sheet opens.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void workflow<ImportCandidate[]>('', 'import_candidates', {}).then(
      (list) => {
        if (!active) return;
        const sessions = list.filter((each) => each.source !== 'cursor');
        setFound(sessions);
        setChosen(
          new Set(
            sessions
              .slice(0, FIRST)
              .filter((each) => !each.imported)
              .map((each) => each.path),
          ),
        );
      },
      (error: unknown) => {
        if (!active) return;
        // A daemon from before this listing refuses it without a folder:
        // there is only nothing to offer. Anything else is worth a look.
        if (errorText(error).includes('cwd must be a nonempty string')) setFound([]);
        else {
          reportUnscoped(error);
          setUnread(true);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);
  const readAgain = () => {
    setUnread(false);
    setAttempt((count) => count + 1);
  };

  const busy = !!run;
  const done = (each: ImportCandidate) => each.imported || progress[each.path] === 'brought';
  const list = found ? (all ? found : found.slice(0, FIRST)) : [];
  const groups = byProject(list);
  const ordered = groups.flatMap((group) => group.sessions);
  const picked = ordered.filter((each) => chosen.has(each.path) && !done(each));
  const failed = ordered.some((each) => progress[each.path] === 'failed');

  const choose = (paths: readonly string[], on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      for (const path of paths)
        if (on) next.add(path);
        else next.delete(path);
      return next;
    });

  async function bring(candidate: ImportCandidate) {
    setProgress((current) => ({ ...current, [candidate.path]: 'bringing' }));
    const id = threadIds.current.get(candidate.path) ?? crypto.randomUUID();
    threadIds.current.set(candidate.path, id);
    try {
      await workflow(id, 'import', {
        source: candidate.source,
        path: candidate.path,
        cwd: candidate.cwd,
        title: candidate.title,
        humanCreated: true,
        ...(candidate.project ? { warp: candidate.project } : {}),
        ...(candidate.parent ? { parent: candidate.parent } : {}),
      });
      setProgress((current) => ({ ...current, [candidate.path]: 'brought' }));
      return true;
    } catch (error) {
      setProgress((current) => ({ ...current, [candidate.path]: 'failed' }));
      reportUnscoped(error);
      return false;
    }
  }

  async function bringAll(): Promise<ImportCandidate[] | null> {
    const going = picked;
    setRun({ total: going.length, through: 0 });
    let ok = true;
    for (const [index, candidate] of going.entries()) {
      if (!(await bring(candidate))) ok = false;
      setRun({ total: going.length, through: index + 1 });
    }
    setRun(undefined);
    // A failure stays in the list to try again; otherwise say where they went.
    return ok ? going : null;
  }

  return {
    found,
    unread,
    readAgain,
    all,
    showAll: () => setAll(true),
    groups,
    picked,
    failed,
    run,
    busy,
    canBring: !busy && !!found && picked.length > 0,
    done,
    chosen,
    choose,
    progress,
    bringAll,
  };
}

/** The sessions found, a tick each and one per project, or why there are none to show. */
export function ImportList({ run }: { run: ImportRun }) {
  const home = useApp((state) => state.home);
  const { found, unread, readAgain, all, groups, busy, done, chosen, choose, progress } = run;
  const where = (candidate: ImportCandidate) => {
    switch (progress[candidate.path]) {
      case 'bringing':
        return 'Bringing over…';
      case 'brought':
        return 'Brought over';
      case 'failed':
        return 'Couldn’t bring it over';
    }
    if (candidate.imported) return 'Already here';
    // The project names the folder above; a worktree or subfolder says where in it.
    const folder = folderOf(candidate.cwd);
    const inside = folder && folder !== candidate.project ? `${folder} · ` : '';
    return `${TOOLS[candidate.source]} · ${inside}${whenOf(candidate.modified)}`;
  };
  if (!found)
    return unread ? (
      <div className="imp-none" role="alert">
        <p>Couldn’t look through Claude Code and Codex just now.</p>
        <button className="btn sm ring" type="button" onClick={readAgain}>
          Try again
        </button>
      </div>
    ) : (
      <div className="imp-list" role="status" aria-label="Looking for sessions">
        <p className="imp-wait">
          <span className="spin sm" aria-hidden="true" />
          Looking through Claude Code and Codex…
        </p>
        {[0, 1, 2].map((row) => (
          <div className="imp-sk" key={row} aria-hidden="true">
            <i />
            <i />
          </div>
        ))}
      </div>
    );
  if (!found.length)
    return (
      <div className="imp-none" role="status">
        <p>No Claude Code or Codex sessions on this computer.</p>
      </div>
    );
  return (
    <div className="imp-list">
      {groups.map((group) => {
        const label = group.name ?? 'Not in a project';
        const pending = group.sessions.filter((each) => !done(each));
        const on = pending.filter((each) => chosen.has(each.path)).length;
        const whole = pending.length > 0 && on === pending.length;
        const part = on > 0 && !whole;
        // The repository's own folder, where a session ran in it rather than a worktree.
        const root = group.name
          ? group.sessions.find((each) => folderOf(each.cwd) === group.name)?.cwd
          : null;
        return (
          <div className="imp-g" key={group.name ?? ''} role="group" aria-label={label}>
            <button
              className="imp-h"
              type="button"
              role="checkbox"
              aria-checked={part ? 'mixed' : whole}
              aria-label={`Every session in ${label}`}
              disabled={busy || !pending.length}
              onClick={() =>
                choose(
                  pending.map((each) => each.path),
                  !whole,
                )
              }
            >
              <Box on={whole} part={part} ghost={!pending.length} />
              <b>{label}</b>
              {root && <small className="mono">{shortPath(root, home)}</small>}
              <small className="imp-n">
                {pending.length ? `${on} of ${pending.length}` : 'All here'}
              </small>
            </button>
            {group.sessions.map((candidate) => {
              const here = done(candidate);
              const state = progress[candidate.path];
              const on = here || chosen.has(candidate.path);
              const depth = group.depths.get(candidate.path);
              return (
                <button
                  key={candidate.path}
                  className="imp-r"
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  data-state={state ?? (candidate.imported ? 'here' : undefined)}
                  style={depth ? ({ '--depth': Math.min(depth, 3) } as CSSProperties) : undefined}
                  disabled={busy || here}
                  onClick={() => choose([candidate.path], !on)}
                >
                  {state === 'bringing' ? (
                    <span className="ck is-ghost">
                      <span className="spin sm" aria-hidden="true" />
                    </span>
                  ) : (
                    <Box on={on && !candidate.imported} ghost={!!candidate.imported} />
                  )}
                  <span>{candidate.title}</span>
                  <small>{where(candidate)}</small>
                </button>
              );
            })}
          </div>
        );
      })}
      {!all && (found?.length ?? 0) > FIRST && (
        <button className="imp-more" type="button" disabled={busy} onClick={run.showAll}>
          Show all {found.length}
        </button>
      )}
    </div>
  );
}

/** A tick: on, part of a project chosen, or a dashed one for what is already here. */
function Box({
  on,
  part = false,
  ghost = false,
}: {
  on: boolean;
  part?: boolean;
  ghost?: boolean;
}) {
  return (
    <span className={`ck${on ? ' is-on' : ''}${part ? ' is-part' : ''}${ghost ? ' is-ghost' : ''}`}>
      {on || ghost ? <Icon name="check" size={11} stroke={3} /> : part ? <i /> : null}
    </span>
  );
}

/** After a run: where the sessions went, each project with how many threads it got. */
function Brought({
  sessions,
  projects,
  close,
}: {
  sessions: readonly ImportCandidate[];
  projects: readonly Project[];
  close(): void;
}) {
  const into = new Map<string | null, number>();
  for (const each of sessions)
    into.set(each.project ?? null, (into.get(each.project ?? null) ?? 0) + 1);
  const n = sessions.length;
  return (
    <Sheet
      title={`Brought over ${n} ${n === 1 ? 'session' : 'sessions'}`}
      about="Each is an idle thread in its project, with its whole history. Write to one to carry on."
      close={close}
    >
      <div className="box">
        <div className="bx">
          {[...into].map(([name, threads]) => {
            const project = name ? projects.find((each) => each.name === name) : undefined;
            return (
              <div className="ord" key={name ?? ''}>
                <span className="ord-i">
                  <Icon name={name ? 'repo' : 'message'} size={15} />
                </span>
                <div>
                  <b>{name ?? 'Not in a project'}</b>
                  <small>
                    {threads} {threads === 1 ? 'thread' : 'threads'}
                  </small>
                </div>
                {project && (
                  <button
                    className="btn sm ring"
                    type="button"
                    onClick={() => {
                      close();
                      go({ page: 'project', key: project.key });
                    }}
                  >
                    Open
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <footer className="sh-f">
        <span>
          <Icon name="check" size={14} stroke={2.2} />
          The sessions stay where they were, too.
        </span>
        <button className="btn pri" type="button" data-first onClick={close}>
          Done
        </button>
      </footer>
    </Sheet>
  );
}
