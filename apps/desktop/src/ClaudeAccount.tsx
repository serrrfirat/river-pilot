import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { backend } from './api';
import { forgetClaudeArtifacts } from './claudeArtifacts';
import { ErrorDetails } from './ErrorDetails';
import { openWebUrl, safeWebUrl } from './openLink';

/**
 * Claude Code's sign-in on the host (crates/core/src/claude_account.rs): only so it can make and
 * share artifacts on claude.ai. River Pilot runs Claude Code's own sign-in and never holds it.
 */
export interface ClaudeAccountStatus {
  /** Claude Code is on the host; a sign-in installs it first when it is not. */
  installed: boolean;
  signedIn: boolean;
  email: string | null;
  /** The Claude plan, where Claude Code says. */
  plan: string | null;
  /** A sign-in, or the install before it, is under way. */
  pending: boolean;
  installing: boolean;
  /** The sign-in page Claude Code opened, to open again. */
  url: string | null;
  /** Why the last sign-in did not finish, in words for the user. */
  error: string | null;
}

export const CLAUDE_ACCOUNT_EVENT = 'river-pilot-claude-account';

type Operation = 'begin' | 'code' | 'cancel' | 'sign_out';

/**
 * The host's Claude Code sign-in, kept current by its events, and what can be done with it, while
 * `enabled`. Each operation shows at once (`phase`), before the host answers.
 */
export function useClaudeAccount(enabled = true) {
  const [status, setStatus] = useState<ClaudeAccountStatus | null>(null);
  const [phase, setPhase] = useState<Operation | null>(null);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const requests = useRef({ generation: 0 });
  const refresh = useCallback(async () => {
    const current = ++requests.current.generation;
    const next = await backend<ClaudeAccountStatus>('claude_account_status', {});
    if (current === requests.current.generation) setStatus(next);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const tracker = requests.current;
    let disposed = false;
    const update = () => {
      if (!disposed)
        void refresh().catch((failure: unknown) => {
          // A host that cannot say leaves the account unknown; why is for the debug log.
          console.debug('Reading the Claude sign-in failed', failure);
        });
    };
    const stops = [listen(CLAUDE_ACCOUNT_EVENT, update), listen('river-pilot-resync', update)];
    void Promise.all(stops)
      .then(update)
      .catch((failure: unknown) =>
        console.debug('Listening for the Claude sign-in failed', failure),
      );
    return () => {
      disposed = true;
      tracker.generation++;
      for (const stop of stops) void stop.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [refresh, enabled]);
  /** Runs `operation`; true once it and the refresh after it succeeded. */
  const perform = async (operation: Operation, code?: string): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPhase(operation);
    setError('');
    try {
      await backend(`claude_account_${operation}`, operation === 'code' ? { code } : {});
      if (operation === 'sign_out') forgetClaudeArtifacts();
      await refresh();
      return true;
    } catch (failure) {
      setError(String(failure).replace(/^Error: /, ''));
      return false;
    } finally {
      busy.current = false;
      setPhase(null);
    }
  };
  return { status, phase, error, perform };
}

export type ClaudeAccount = ReturnType<typeof useClaudeAccount>;

/** Who Claude Code is signed in as, and on what plan. */
export function claudeSignedInAs(status: ClaudeAccountStatus) {
  return [status.email ? `Signed in as ${status.email}` : 'Signed in', status.plan]
    .filter(Boolean)
    .join(' · ');
}

/**
 * A sign-in under way: the page to open again, and a field for the code the page shows when it
 * cannot hand the sign-in back to Claude Code by itself.
 */
export function ClaudeSignInPending({ account }: { account: ClaudeAccount }) {
  const { status, phase, perform } = account;
  const [code, setCode] = useState('');
  const page = safeWebUrl(status?.url ?? '');
  const finish = async () => {
    if (await perform('code', code.trim())) setCode('');
  };
  if (!status?.pending || status.installing || !status.url) return null;
  return (
    <div className="claude-sign-in-code" role="group" aria-label="Claude sign-in code">
      <label htmlFor="claude-sign-in-code">If the page shows a code, paste it here</label>
      <div className="row">
        <input
          id="claude-sign-in-code"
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
              void finish();
            }
          }}
        />
        <button
          type="button"
          disabled={phase !== null || !code.trim()}
          onClick={() => void finish()}
        >
          {phase === 'code' ? 'Checking…' : 'Finish'}
        </button>
      </div>
      {page && (
        <p>
          Browser didn’t open?{' '}
          <a
            href={page}
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault();
              void openWebUrl(page).catch(() => {});
            }}
          >
            Open the sign-in page
          </a>
        </p>
      )}
    </div>
  );
}

/**
 * Settings › Artifacts' claude.ai block: Claude Code's sign-in on the host, and, once signed in,
 * whether it publishes the artifacts agents make (`toggle`, the `claudeArtifacts.publish` box).
 */
export function ClaudeArtifactsSettings({ toggle }: { toggle: ReactNode }) {
  const account = useClaudeAccount();
  const { status, phase, error, perform } = account;
  const pending = !!status?.pending || phase === 'begin';
  const failure = error || (!pending && status?.error) || '';
  const line =
    phase === 'begin'
      ? 'Starting sign-in…'
      : phase === 'sign_out'
        ? 'Signing out…'
        : phase === 'cancel'
          ? 'Canceling sign-in…'
          : status?.installing
            ? 'Installing Claude Code, then your browser opens to sign in…'
            : status?.pending
              ? 'Finish signing in to Claude in your browser.'
              : status?.signedIn
                ? claudeSignedInAs(status)
                : status
                  ? 'Not signed in.'
                  : 'Checking…';
  return (
    <section
      className="claude-artifacts"
      aria-label="Claude account"
      aria-busy={pending || phase !== null}
    >
      <h4 className="settings-heading">Share on claude.ai</h4>
      <p className="muted">
        Sign in with Claude and each artifact an agent makes is published to claude.ai too, kept
        current there and private until you share it. Claude Code on this computer does the
        publishing. Signing in with Claude is only for artifacts: threads keep their own models.
      </p>
      <p className="claude-artifacts-status" role="status">
        {line}
      </p>
      {status?.signedIn && !pending && toggle}
      <ClaudeSignInPending account={account} />
      <div className="row">
        {pending ? (
          <button type="button" disabled={phase !== null} onClick={() => void perform('cancel')}>
            Cancel sign-in
          </button>
        ) : status?.signedIn ? (
          <button type="button" disabled={phase !== null} onClick={() => void perform('sign_out')}>
            Sign out of Claude
          </button>
        ) : (
          <button type="button" disabled={phase !== null} onClick={() => void perform('begin')}>
            Sign in with Claude
          </button>
        )}
      </div>
      {status?.signedIn && !pending && (
        <p className="muted">
          Signing out stops publishing, and signs Claude Code out on this computer.
        </p>
      )}
      {failure && (
        <ErrorDetails
          message={
            phase === null && !error
              ? 'Signing in to Claude didn’t finish. Try again.'
              : 'Couldn’t update your Claude sign-in. Try again.'
          }
          detail={failure}
        />
      )}
    </section>
  );
}
