import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { workflow } from './api';
import { onBackdropClick, useEscape } from './hooks';
import { errorText, report } from './report';
import { localTimestamp } from './Timestamp';
import { ToolMark } from './ToolMark';
import type { ImportCandidate } from './types';
import riverPilotIcon from '../icon.png';

/** Rows shown before "Show all". */
const FIRST = 6;

type Progress = 'importing' | 'imported' | 'failed';

const folderName = (cwd: string | null) => cwd?.split('/').filter(Boolean).pop() ?? '';

/**
 * Sessions under one project, as Claude Code and Codex list them; `name` is null for none. Each
 * session spawned from another follows it, `depths` deep (by path; absent for one at the top).
 */
export interface ProjectSessions {
  name: string | null;
  sessions: ImportCandidate[];
  depths: ReadonlyMap<string, number>;
}

/**
 * The project a session imports into: the one its daemon named, else, from a daemon too old to
 * name projects, the folder it ran in.
 */
const projectOf = (candidate: ImportCandidate) =>
  candidate.project === undefined ? folderName(candidate.cwd) || null : candidate.project;

/**
 * `sessions` by project, each project where its newest session falls in the newest-first list,
 * its sessions newest first with each one spawned from another right under it, and the sessions
 * with no project last.
 */
export function byProject(sessions: readonly ImportCandidate[]): ProjectSessions[] {
  const groups = new Map<string | null, ImportCandidate[]>();
  for (const session of sessions) {
    const name = projectOf(session);
    const group = groups.get(name);
    if (group) group.push(session);
    else groups.set(name, [session]);
  }
  const named = [...groups].filter(([name]) => name !== null);
  const loose = groups.get(null);
  return [...named, ...(loose ? [[null, loose] as const] : [])].map(([name, each]) => ({
    name,
    ...nested(each),
  }));
}

/** `sessions`, newest first, each one spawned from another of them right under it. */
function nested(sessions: readonly ImportCandidate[]) {
  const byId = new Map(sessions.flatMap((each) => (each.session ? [[each.session, each]] : [])));
  const children = new Map<ImportCandidate, ImportCandidate[]>();
  const roots: ImportCandidate[] = [];
  for (const session of sessions) {
    const parent = session.parent ? byId.get(session.parent) : undefined;
    if (parent && parent !== session)
      children.set(parent, [...(children.get(parent) ?? []), session]);
    else roots.push(session);
  }
  const ordered: ImportCandidate[] = [];
  const depths = new Map<string, number>();
  const visit = (session: ImportCandidate, depth: number) => {
    if (depths.has(session.path)) return;
    depths.set(session.path, depth);
    ordered.push(session);
    for (const child of children.get(session) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // A loop of sessions each spawned from the next has no top: each stands alone.
  for (const session of sessions) visit(session, 0);
  for (const [path, depth] of depths) if (!depth) depths.delete(path);
  return { sessions: ordered, depths };
}

/**
 * Recent Claude Code and Codex sessions from any project on this machine, to bring in: in
 * first-run setup, and in the Import sessions dialog (`dialog`). They are listed under their
 * projects, as those tools list them. Every shown session starts chosen; one button imports
 * them, each as a thread with its history in the folder it ran in, in a warp named after its
 * project, so the sidebar keeps the projects they had.
 * In setup it is absent when there are none, or when the daemon is too old to list them without
 * a folder; the dialog says so instead.
 */
export function ImportRecent({
  dialog = false,
  finished,
}: {
  dialog?: boolean;
  /** Called once a run brought every chosen session over, so a dialog can close. */
  finished?(): void;
}) {
  const [found, setFound] = useState<ImportCandidate[]>();
  const [all, setAll] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  // The run the Import button started: how many it brings over, and how many are through.
  const [run, setRun] = useState<{ total: number; through: number }>();
  // One thread ID a session, kept across tries: the daemon answers a repeat with the thread the
  // first made, so a try whose answer was lost never brings a session over twice.
  const threadIds = useRef(new Map<string, string>());
  useEffect(() => {
    let active = true;
    void workflow<ImportCandidate[]>('', 'import_candidates', {}).then(
      (list) => {
        if (active) setFound(list.filter((each) => each.source !== 'cursor'));
      },
      (error: unknown) => {
        if (!active) return;
        setFound([]);
        // A daemon from before this feature refuses a listing without a folder; that only means
        // there is nothing to offer. Anything else is an error.
        if (!errorText(error).includes('cwd must be a nonempty string')) void report(error);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  if (!found)
    return (
      <div className="setup-import">
        {!dialog && <Or />}
        {!dialog && <h3>Bring your sessions</h3>}
        <Searching />
      </div>
    );
  if (!found.length)
    return dialog ? (
      <p className="setup-import-none muted" role="status">
        No Claude Code or Codex sessions on this computer.
      </p>
    ) : null;
  // In the order the list shows them, by project, which is the order a run brings them over.
  const shown = byProject(all ? found : found.slice(0, FIRST)).flatMap((each) => each.sessions);
  // Brought over: in this run, or as a thread before.
  const done = (each: ImportCandidate) => each.imported || progress[each.path] === 'imported';
  const chosen = shown.filter((each) => !left.has(each.path) && !done(each));
  const busy = Object.values(progress).includes('importing');

  async function bring(candidate: ImportCandidate) {
    setProgress((current) => ({ ...current, [candidate.path]: 'importing' }));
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
      setProgress((current) => ({ ...current, [candidate.path]: 'imported' }));
      return true;
    } catch (error) {
      setProgress((current) => ({ ...current, [candidate.path]: 'failed' }));
      void report(error);
      return false;
    }
  }

  const status = (candidate: ImportCandidate) => {
    switch (progress[candidate.path]) {
      case 'imported':
        return 'Imported';
      case 'importing':
        return 'Importing…';
      case 'failed':
        return 'Couldn’t import';
      default: {
        if (candidate.imported) return 'Already imported';
        const when = localTimestamp(candidate.modified, 'date') ?? '';
        // The project names the folder above; a worktree or subfolder says where in it.
        const folder = folderName(candidate.cwd);
        return folder && folder !== projectOf(candidate) ? `${folder} · ${when}` : when;
      }
    }
  };

  // What can still be chosen: shown and not brought over yet.
  const open = shown.filter((each) => !done(each));
  const everyOne = open.length > 0 && open.every((each) => !left.has(each.path));
  const choose = (paths: readonly string[], on: boolean) =>
    setLeft((current) => {
      const next = new Set(current);
      for (const path of paths)
        if (on) next.delete(path);
        else next.add(path);
      return next;
    });

  return (
    <div className="setup-import">
      {!dialog && <Or />}
      <div className="setup-import-head">
        <h3>{dialog ? 'Recent sessions' : 'Bring your sessions'}</h3>
        {open.length > 1 && (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => {
              choose(
                open.map((each) => each.path),
                !everyOne,
              );
            }}
          >
            {everyOne ? 'Select none' : 'Select all'}
          </button>
        )}
      </div>
      <p className="muted">
        Your {shown.length} most recent Claude Code and Codex sessions, by project. Each project
        becomes a warp in the sidebar, with its sessions as threads.
      </p>
      <div className="setup-import-projects">
        {byProject(shown).map((project) => {
          const label = project.name ?? 'No project';
          const pending = project.sessions.filter((each) => !done(each));
          const picked = pending.filter((each) => !left.has(each.path)).length;
          return (
            <section
              key={project.name ?? ''}
              className="setup-import-project"
              aria-label={label}
              data-loose={project.name === null || undefined}
            >
              <label className="setup-import-project-head">
                <span className="setup-import-project-name">{label}</span>
                <span className="setup-import-project-count">
                  {project.sessions.length} {project.sessions.length === 1 ? 'session' : 'sessions'}
                </span>
                {pending.length > 1 && (
                  <input
                    type="checkbox"
                    aria-label={`Import every session in ${label}`}
                    checked={picked === pending.length}
                    ref={(node) => {
                      if (node) node.indeterminate = picked > 0 && picked < pending.length;
                    }}
                    disabled={busy}
                    onChange={() =>
                      choose(
                        pending.map((each) => each.path),
                        picked < pending.length,
                      )
                    }
                  />
                )}
              </label>
              <ul>
                {project.sessions.map((candidate) => {
                  // Brought over before this list opened: no tick turns for it.
                  const state =
                    progress[candidate.path] ?? (candidate.imported ? 'earlier' : undefined);
                  const on = !left.has(candidate.path);
                  const depth = project.depths.get(candidate.path);
                  return (
                    <li
                      key={candidate.path}
                      data-on={on || undefined}
                      data-state={state}
                      data-nested={depth ? true : undefined}
                      style={
                        depth ? ({ '--depth': Math.min(depth, 3) } as CSSProperties) : undefined
                      }
                    >
                      <label>
                        <ToolMark source={candidate.source} />
                        <span className="setup-import-title">{candidate.title}</span>
                        <span className="setup-import-where">{status(candidate)}</span>
                        <input
                          type="checkbox"
                          aria-label={`Import ${candidate.title}`}
                          checked={on || done(candidate)}
                          disabled={busy || done(candidate)}
                          onChange={() => choose([candidate.path], !on)}
                        />
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      {/* Always there, so nothing moves as the count changes. */}
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={busy || !chosen.length}
          // Fills from the left as the run goes.
          style={run ? ({ '--progress': run.through / run.total } as CSSProperties) : undefined}
          data-running={run ? true : undefined}
          onClick={async () => {
            setRun({ total: chosen.length, through: 0 });
            let failed = false;
            for (const [index, candidate] of chosen.entries()) {
              if (!(await bring(candidate))) failed = true;
              setRun({ total: chosen.length, through: index + 1 });
            }
            setRun(undefined);
            // A failure stays on screen to retry; otherwise a moment to see it done.
            if (!failed && finished) setTimeout(finished, 700);
          }}
        >
          {run
            ? `Importing ${Math.min(run.through + 1, run.total)} of ${run.total}…`
            : busy
              ? 'Importing…'
              : !open.length
                ? 'Imported'
                : chosen.length
                  ? `Import ${chosen.length} ${chosen.length === 1 ? 'session' : 'sessions'}`
                  : 'Import'}
        </button>
        {!all && found.length > FIRST && (
          <button
            type="button"
            className="link"
            onClick={() => {
              setAll(true);
            }}
          >
            Show all {found.length}
          </button>
        )}
      </div>
    </div>
  );
}

/** In setup the sessions are the other way to begin, under the first thread: a rule says so. */
/** A rule with "or" in its middle, between two ways to begin. */
export function Or() {
  return (
    <div className="setup-or" role="separator">
      or
    </div>
  );
}

/**
 * Import sessions, from the command palette, the File menu or New thread with options. It closes
 * itself once a run brings every chosen session over.
 */
export function ImportDialog({ close }: { close(): void }) {
  useEscape(true, close);
  return (
    <div className="modal-backdrop" data-tauri-drag-region="deep" onClick={onBackdropClick(close)}>
      <div
        className="modal import-dialog"
        role="dialog"
        aria-label="Import sessions"
        data-tauri-drag-region="false"
      >
        <div className="import-dialog-head">
          <h2>Import sessions</h2>
          <button type="button" className="link" onClick={close}>
            Done
          </button>
        </div>
        <ImportRecent dialog finished={close} />
      </div>
    </div>
  );
}

/**
 * While the daemon reads the sessions: River Pilot's mark between the two tools', joined to each by a
 * dotted line whose dots drift from the tool into River Pilot, over placeholder rows where the list
 * will be.
 */
function Searching() {
  return (
    <div className="import-searching" role="status" aria-label="Looking for sessions">
      <div className="import-searching-marks" aria-hidden="true">
        <ToolMark source="claude" />
        <span className="import-searching-link" />
        <img className="import-searching-river-pilot" src={riverPilotIcon} alt="" />
        <span className="import-searching-link" data-inward />
        <ToolMark source="codex" />
      </div>
      <span className="muted">Looking through Claude Code and Codex…</span>
      <ul className="import-skeleton" aria-hidden="true">
        {[0, 1, 2].map((row) => (
          <li key={row}>
            <span />
            <span />
          </li>
        ))}
      </ul>
    </div>
  );
}
