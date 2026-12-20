import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ClaudeSignInPending, useClaudeAccount } from './ClaudeAccount';
import {
  clearImportRun,
  importClaudeArtifacts,
  importing,
  importSummary,
  listClaudeArtifacts,
  useClaudeImport,
  usePicks,
  type ImportOutcome,
} from './claudeImport';
import './claudeImport.css';
import { claimEscape, useEscape } from './hooks';

/**
 * Bringing the user's claude.ai artifacts into thread `threadId`'s library: sign in with Claude
 * when Claude Code isn't, see the list Claude Code reads, pick, and import. The import goes on
 * in the background; closing the dialog doesn't stop it.
 */
export function ClaudeImportDialog({
  threadId,
  close,
}: {
  /** The thread the artifacts come over into. */
  threadId: string;
  close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const account = useClaudeAccount();
  const { status, phase } = account;
  const { artifacts, listing, listError, run } = useClaudeImport();
  const { picked, shown, toggle, all, toggleAll } = usePicks(artifacts);
  const signedIn = !!status?.signedIn && !status.pending;
  const busy = importing(run);
  const dismiss = useCallback(() => {
    dialog.current?.close();
    // An outcome the user saw is put away; one still running goes on.
    clearImportRun();
    close();
  }, [close]);
  useEscape(true, dismiss);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  // Each time it opens signed in, and once a sign-in here finishes, the list is read again;
  // the last one shows meanwhile.
  useEffect(() => {
    if (signedIn) void listClaudeArtifacts();
  }, [signedIn]);

  const start = () => void importClaudeArtifacts(threadId, shown);

  // On the page's body, so the library's own layout rules don't reach it.
  return createPortal(
    <dialog
      ref={dialog}
      className="modal claude-import"
      aria-labelledby="claude-import-title"
      aria-describedby="claude-import-about"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (claimEscape(event.nativeEvent)) dismiss();
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header>
        <h2 id="claude-import-title">Import from claude.ai</h2>
        <button type="button" aria-label="Close" onClick={dismiss}>
          ×
        </button>
      </header>
      {!status ? (
        <p id="claude-import-about" className="claude-import-note" role="status">
          Checking your Claude sign-in…
        </p>
      ) : !signedIn ? (
        <div className="claude-import-sign-in">
          <p id="claude-import-about" className="claude-import-note">
            Sign in with Claude to bring your claude.ai artifacts here. Claude Code on this computer
            signs in and reads them; River Pilot never sees your account. Signed in, the artifacts
            agents make are published to your claude.ai too, private until you share them.
          </p>
          <ClaudeSignInPending account={account} />
          <div className="row">
            {status.pending ? (
              <button
                type="button"
                disabled={phase !== null}
                onClick={() => void account.perform('cancel')}
              >
                Cancel sign-in
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={phase !== null}
                onClick={() => void account.perform('begin')}
              >
                {phase === 'begin' ? 'Starting sign-in…' : 'Sign in with Claude'}
              </button>
            )}
          </div>
          {account.error && (
            <p className="claude-import-error" role="alert">
              {account.error}
            </p>
          )}
        </div>
      ) : run?.phase === 'finished' ? (
        <Outcome results={run.results} done={dismiss} />
      ) : (
        <>
          <p id="claude-import-about" className="claude-import-note">
            Your artifacts on claude.ai, as Claude Code on this computer lists them. Each comes over
            as an artifact of this thread; bringing one over again updates it.
          </p>
          {listError ? (
            <div className="claude-import-error" role="alert">
              <p>Claude Code couldn’t list them: {listError}</p>
              <button type="button" onClick={() => void listClaudeArtifacts()}>
                Try again
              </button>
            </div>
          ) : !artifacts ? (
            <p className="claude-import-wait" role="status" aria-busy="true">
              <span className="claude-import-spinner" aria-hidden="true" />
              Asking Claude Code for your artifacts…
            </p>
          ) : !artifacts.length ? (
            <p className="claude-import-note" role="status">
              {listing ? 'Looking again…' : 'You have no artifacts on claude.ai yet.'}
            </p>
          ) : (
            <>
              <label className="claude-import-all">
                <input type="checkbox" checked={all} disabled={busy} onChange={toggleAll} />
                Select all
                <small>
                  {listing ? 'Looking for new ones…' : `${artifacts.length} on claude.ai`}
                </small>
              </label>
              <ul className="claude-import-list" aria-label="Your claude.ai artifacts">
                {artifacts.map((artifact) => (
                  <li key={artifact.url}>
                    <label>
                      <input
                        type="checkbox"
                        checked={picked.has(artifact.url)}
                        disabled={busy}
                        onChange={() => toggle(artifact.url)}
                      />
                      <span className="claude-import-title" title={artifact.url}>
                        {artifact.title}
                      </span>
                      {artifact.imported && (
                        <span className="claude-import-here">Already here</span>
                      )}
                      <small>{artifact.updated}</small>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
          {run?.phase === 'refused' && (
            <p className="claude-import-error" role="alert">
              {run.error}
            </p>
          )}
          <footer>
            {importing(run) ? (
              <div className="claude-import-progress" role="status">
                <progress max={run.total} value={run.done} />
                <span>
                  Bringing over {Math.min(run.done + 1, run.total)} of {run.total}
                  {run.title ? `: ${run.title}` : ''}…
                </span>
                <small>You can close this; the import goes on.</small>
              </div>
            ) : (
              <span className="claude-import-count">
                {artifacts?.length ? `${shown.length} picked` : ''}
              </span>
            )}
            <button type="button" onClick={dismiss}>
              {busy ? 'Close' : 'Cancel'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !shown.length}
              onClick={start}
            >
              {shown.length > 1 ? `Import ${shown.length}` : 'Import'}
            </button>
          </footer>
        </>
      )}
    </dialog>,
    document.body,
  );
}

/** What an import brought over, and why any didn't come over. */
function Outcome({ results, done }: { results: readonly ImportOutcome[]; done(): void }) {
  const missed = results.filter((result) => result.state === 'failed');
  return (
    <>
      <p id="claude-import-about" className="claude-import-summary" role="status">
        {importSummary(results)}
      </p>
      {missed.length > 0 && (
        <ul className="claude-import-missed" aria-label="Didn’t come over">
          {missed.map((result) => (
            <li key={result.url}>
              <b>{result.title}</b>
              <small>{result.reason}</small>
            </li>
          ))}
        </ul>
      )}
      <footer>
        <span />
        <button type="button" className="primary" onClick={done}>
          Done
        </button>
      </footer>
    </>
  );
}
