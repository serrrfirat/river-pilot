import { useEffect, useState, useSyncExternalStore } from 'react';
import { useClaudeAccount, type ClaudeAccount } from '../../ClaudeAccount';
import {
  clearImportRun,
  importClaudeArtifacts,
  importing,
  importSummary,
  listClaudeArtifacts,
  useClaudeImport,
  usePicks,
  type ImportOutcome,
} from '../../claudeImport';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';

let shown = false;
const watchers = new Set<() => void>();
const show = (next: boolean) => {
  shown = next;
  watchers.forEach((watcher) => watcher());
};

/** Opens the sheet that brings claude.ai artifacts over: from the library, ⌘K or Settings. */
export const openClaudeImport = () => show(true);

/** Where App keeps the sheet, open once `openClaudeImport` asks; they land in `chief`'s library. */
export function ClaudeImportHost({ chief }: { chief: string | undefined }) {
  const open = useSyncExternalStore(
    (watcher) => {
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },
    () => shown,
  );
  return open && chief ? <ClaudeImportSheet owner={chief} onClose={() => show(false)} /> : null;
}

/** A tick box, as the board draws one: on, or empty. */
function Tick({ on, part = false }: { on: boolean; part?: boolean }) {
  return (
    <span className={`ck${on ? ' is-on' : ''}${part ? ' is-part' : ''}`} aria-hidden="true">
      {on ? <Icon name="check" size={11} stroke={3} /> : part ? <i /> : null}
    </span>
  );
}

/**
 * Bringing the user's claude.ai artifacts into the Chief's library, as the board's "Bring your
 * sessions" sheet brings sessions: sign in with Claude when Claude Code isn't, tick the ones to
 * bring, and bring them over. The import goes on after the sheet closes; the library's action
 * says so while it runs.
 */
function ClaudeImportSheet({ owner, onClose }: { owner: string; onClose(): void }) {
  const account = useClaudeAccount();
  const { status } = account;
  const { artifacts, listing, listError, run } = useClaudeImport();
  const { picked, shown, toggle, all, toggleAll } = usePicks(artifacts);
  const signedIn = !!status?.signedIn && !status.pending;
  const busy = importing(run);
  const close = () => {
    clearImportRun();
    onClose();
  };
  // Read again each time it opens signed in, and once a sign-in here finishes; the last list
  // shows meanwhile.
  useEffect(() => {
    if (signedIn) void listClaudeArtifacts();
  }, [signedIn]);

  const count = (n: number) => `${n} ${n === 1 ? 'artifact' : 'artifacts'}`;
  let body;
  let foot;
  if (!status) {
    body = (
      <p className="cimp-wait" role="status">
        <span className="spin" aria-hidden="true" />
        Checking your Claude sign-in…
      </p>
    );
  } else if (!signedIn) {
    body = <SignIn account={account} />;
    foot = (
      <footer className="sh-f">
        <span>River Pilot never sees your Claude account.</span>
        <button className="btn ghost" type="button" onClick={close}>
          Cancel
        </button>
      </footer>
    );
  } else if (run?.phase === 'finished') {
    body = <Outcome results={run.results} />;
    foot = (
      <footer className="sh-f">
        <span>
          <Icon name="check" size={14} stroke={2.2} />
          They stay on claude.ai, too.
        </span>
        <button className="btn pri" type="button" onClick={close}>
          Done
        </button>
      </footer>
    );
  } else {
    body = listError ? (
      <div className="cimp-err" role="alert">
        <p>Claude Code couldn’t list them. {listError}</p>
        <button className="btn sm ring" type="button" onClick={() => void listClaudeArtifacts()}>
          Try again
        </button>
      </div>
    ) : !artifacts ? (
      <p className="cimp-wait" role="status" aria-busy="true">
        <span className="spin" aria-hidden="true" />
        Asking Claude Code for your artifacts…
      </p>
    ) : !artifacts.length ? (
      <p className="empty" role="status">
        {listing ? 'Looking again…' : 'Nothing on claude.ai yet.'}
      </p>
    ) : (
      <div className="imp-list cimp-list">
        <div className="imp-g">
          <button
            className="imp-h"
            type="button"
            aria-pressed={all}
            disabled={busy}
            onClick={toggleAll}
          >
            <Tick on={all} part={!all && shown.length > 0} />
            <b>Your artifacts</b>
            {listing && (
              <small className="cimp-again">
                <span className="spin" aria-hidden="true" />
                Looking for new ones
              </small>
            )}
            <small className="imp-n">
              {shown.length} of {artifacts.length}
            </small>
          </button>
          {artifacts.map((artifact) => {
            const on = picked.has(artifact.url);
            return (
              <button
                key={artifact.url}
                className="imp-r"
                type="button"
                aria-pressed={on}
                disabled={busy}
                title={artifact.url}
                onClick={() => toggle(artifact.url)}
              >
                <Tick on={on} />
                <span>{artifact.title}</span>
                {artifact.imported && <em className="badge xs ok">Here already</em>}
                <small>{artifact.updated}</small>
              </button>
            );
          })}
        </div>
      </div>
    );
    foot = (
      <>
        {run?.phase === 'refused' && (
          <p className="cimp-err" role="alert">
            {run.error}
          </p>
        )}
        <footer className="sh-f">
          {importing(run) ? (
            <div className="cimp-run" role="status">
              <span className="cimp-bar" aria-hidden="true">
                <i
                  style={{
                    width: `${(100 * run.done) / Math.max(run.total, 1)}%`,
                  }}
                />
              </span>
              <span>
                Bringing over {Math.min(run.done + 1, run.total)} of {run.total}
                {run.title ? `: ${run.title}` : ''}
              </span>
              <small>Close this whenever; it carries on.</small>
            </div>
          ) : (
            <span>Bringing one over again updates it.</span>
          )}
          <button className="btn ghost" type="button" onClick={close}>
            {busy ? 'Close' : 'Cancel'}
          </button>
          <button
            className="btn pri"
            type="button"
            disabled={busy || !shown.length}
            onClick={() => void importClaudeArtifacts(owner, shown)}
          >
            {shown.length ? `Bring over ${count(shown.length)}` : 'Bring over'}
          </button>
        </footer>
      </>
    );
  }

  const finished = run?.phase === 'finished';
  return (
    <Sheet
      className="imp cimp"
      title={finished ? 'Brought over from claude.ai' : 'Bring your claude.ai artifacts'}
      about={
        finished
          ? undefined
          : signedIn
            ? 'Your own artifacts on claude.ai, as Claude Code on this computer reads them. Each lands in the Chief’s library.'
            : 'Claude Code on this computer reads them for you once it is signed in to your Claude account.'
      }
      close={close}
    >
      {body}
      {foot}
    </Sheet>
  );
}

/** Signing Claude Code in, from the sheet: the browser opens; a code goes here if it shows one. */
function SignIn({ account }: { account: ClaudeAccount }) {
  const { status, phase, error, perform } = account;
  const [code, setCode] = useState('');
  const page = safeWebUrl(status?.url ?? '');
  const waiting = !!status?.pending || phase === 'begin';
  return (
    <div className="cimp-in">
      <div className="ord">
        <span className="ord-i">
          <Icon name="key" size={15} />
        </span>
        <div>
          <b>{waiting ? 'Finish signing in in your browser' : 'Sign in with Claude'}</b>
          <small>
            {status?.installing
              ? 'Installing Claude Code first, then your browser opens.'
              : waiting
                ? 'Claude Code opened your browser to sign in to your Claude account.'
                : 'Signed in, the artifacts agents make are published to your claude.ai too, private until you share them.'}
          </small>
        </div>
        {waiting ? (
          <button
            className="btn sm ghost"
            type="button"
            disabled={phase !== null}
            onClick={() => void perform('cancel')}
          >
            Stop signing in
          </button>
        ) : (
          <button
            className="btn sm pri"
            type="button"
            disabled={phase !== null}
            onClick={() => void perform('begin')}
          >
            Sign in
          </button>
        )}
      </div>
      {waiting && status?.url && (
        <div className="cimp-code">
          <label htmlFor="cimp-code">If the page shows a code, paste it here</label>
          <div>
            <input
              id="cimp-code"
              value={code}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              disabled={phase !== null}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && code.trim()) {
                  event.preventDefault();
                  void perform('code', code.trim()).then((done) => done && setCode(''));
                }
              }}
            />
            <button
              className="btn sm ring"
              type="button"
              disabled={phase !== null || !code.trim()}
              onClick={() => void perform('code', code.trim()).then((done) => done && setCode(''))}
            >
              {phase === 'code' ? 'Checking…' : 'Finish'}
            </button>
          </div>
          {page && (
            <button
              className="link"
              type="button"
              onClick={() => void openWebUrl(page).catch(() => {})}
            >
              Open the sign-in page again
            </button>
          )}
        </div>
      )}
      {(error || (!waiting && status?.error)) && (
        <p className="cimp-err" role="alert">
          {error || status?.error}
        </p>
      )}
    </div>
  );
}

/** What came over, and why any didn't. */
function Outcome({ results }: { results: readonly ImportOutcome[] }) {
  const missed = results.filter((result) => result.state === 'failed');
  const came = results.filter((result) => result.state !== 'failed');
  return (
    <>
      <p className="cimp-sum" role="status">
        {importSummary(results)}
      </p>
      <div className="box">
        <div className="bx">
          {came.map((result) => (
            <div className="ord" key={result.url}>
              <span className="ord-i">
                <Icon name="check" size={15} stroke={2.2} />
              </span>
              <div>
                <b>{result.title}</b>
                <small>
                  {result.state === 'updated'
                    ? 'Updated to its newest version'
                    : result.state === 'unchanged'
                      ? 'Already up to date'
                      : result.linked
                        ? 'Linked to its claude.ai page: edits here publish there'
                        : 'In your library'}
                </small>
              </div>
            </div>
          ))}
          {missed.map((result) => (
            <div className="ord is-miss" key={result.url}>
              <span className="ord-i">
                <Icon name="alert" size={15} />
              </span>
              <div>
                <b>{result.title}</b>
                <small>{result.reason}</small>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
