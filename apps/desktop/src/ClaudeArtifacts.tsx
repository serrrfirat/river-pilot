import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ClaudeSignInPending, useClaudeAccount } from './ClaudeAccount';
import {
  changedAt,
  listClaudeArtifacts,
  listClaudeArtifactsIfStale,
  listedAgo,
  openClaudeArtifact,
  useClaudeArtifacts,
} from './claudeArtifacts';
import './claudeArtifacts.css';
import { claimEscape, useEscape } from './hooks';

const when = (at: string) =>
  new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * The user's claude.ai artifacts, only to look at: sign in with Claude when Claude Code isn't,
 * then see the list Claude Code reads. Each opens on claude.ai, in the browser; nothing comes
 * into the library.
 */
export function ClaudeArtifactsDialog({ close }: { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const account = useClaudeAccount();
  const { status, phase } = account;
  const { artifacts, at, listing, failed } = useClaudeArtifacts();
  const signedIn = !!status?.signedIn && !status.pending;
  const dismiss = useCallback(() => {
    dialog.current?.close();
    close();
  }, [close]);
  useEscape(true, dismiss);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  // Signed in, and once a sign-in here finishes, a listing a few minutes old is read again; the
  // last one shows meanwhile.
  useEffect(() => {
    if (signedIn) listClaudeArtifactsIfStale();
  }, [signedIn]);
  const again = () => void listClaudeArtifacts();

  // On the page's body, so the library's own layout rules don't reach it.
  return createPortal(
    <dialog
      ref={dialog}
      className="modal claude-artifacts"
      aria-labelledby="claude-artifacts-title"
      aria-describedby="claude-artifacts-about"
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
        <h2 id="claude-artifacts-title">Your claude.ai artifacts</h2>
        <button type="button" aria-label="Close" onClick={dismiss}>
          ×
        </button>
      </header>
      {!status ? (
        <p id="claude-artifacts-about" className="claude-artifacts-note" role="status">
          Checking your Claude sign-in…
        </p>
      ) : !signedIn ? (
        <div className="claude-artifacts-sign-in">
          <p id="claude-artifacts-about" className="claude-artifacts-note">
            Sign in with Claude to see the artifacts you made on claude.ai. Claude Code on this
            computer signs in and lists them; River Pilot never sees your account. Signed in, the
            artifacts agents make are published to your claude.ai too, private until you share them.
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
            <p className="claude-artifacts-error" role="alert">
              {account.error}
            </p>
          )}
        </div>
      ) : (
        <>
          <p id="claude-artifacts-about" className="claude-artifacts-note">
            The ones you made on claude.ai stay there. Each opens on claude.ai, in your browser.
          </p>
          {!artifacts ? (
            failed ? (
              <p className="claude-artifacts-note" role="status">
                Claude Code couldn’t list them just now.
              </p>
            ) : (
              <p className="claude-artifacts-wait" role="status" aria-busy="true">
                <span className="claude-artifacts-spinner" aria-hidden="true" />
                Asking Claude Code for your artifacts…
              </p>
            )
          ) : !artifacts.length ? (
            <p className="claude-artifacts-note" role="status">
              Nothing on claude.ai yet. The artifacts you make there show up here.
            </p>
          ) : (
            <ul className="claude-artifacts-list" aria-label="Your artifacts on claude.ai">
              {artifacts.map((artifact) => (
                <li key={artifact.url}>
                  <button
                    type="button"
                    title="Opens on claude.ai"
                    onClick={() => openClaudeArtifact(artifact)}
                  >
                    <span className="claude-artifacts-title">{artifact.title}</span>
                    <small>{changedAt(artifact.updated, when)}</small>
                    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M5 2.5H2.5v7h7V7M7 2.5h2.5V5M9.5 2.5 5.5 6.5" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <footer>
            <span className="claude-artifacts-count" role="status">
              {listing
                ? 'Looking on claude.ai…'
                : failed && artifacts
                  ? 'Couldn’t look again just now'
                  : at !== null
                    ? listedAgo(at)
                    : ''}
            </span>
            <button type="button" disabled={listing} onClick={again}>
              {failed ? 'Try again' : 'Refresh'}
            </button>
            <button type="button" className="primary" onClick={dismiss}>
              Done
            </button>
          </footer>
        </>
      )}
    </dialog>,
    document.body,
  );
}
