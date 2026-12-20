import { useState } from 'react';
import { claudeSignedInAs, useClaudeAccount } from '../../ClaudeAccount';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import { openClaudeImport } from '../artifacts/ClaudeImportSheet';
import { setConfig } from '../data/actions';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { Group, Row, Switch } from './parts';

/**
 * Models › Claude account › Share on claude.ai, beside the providers, where a Claude sign-in is
 * looked for: Claude Code's own sign-in on this computer, only for
 * artifacts. Signed in, each artifact an agent makes is also published to claude.ai, private
 * until shared; threads keep their own models. River Pilot never reads the sign-in.
 */
export function ClaudeShare() {
  const publish = useApp((state) => state.config.claudeArtifacts?.publish);
  const account = useClaudeAccount();
  const { status, phase, error, perform } = account;
  const [code, setCode] = useState('');
  if (publish === undefined) return null;
  const pending = !!status?.pending || phase === 'begin';
  const failed = !!(error || (!pending && status?.error));
  const page = safeWebUrl(status?.url ?? '');
  const line =
    phase === 'sign_out'
      ? 'Signing out…'
      : phase === 'cancel'
        ? 'Canceling…'
        : status?.installing
          ? 'Installing Claude Code, then your browser opens…'
          : pending
            ? status?.url
              ? 'Finish signing in to Claude in your browser'
              : 'Opening your browser…'
            : status?.signedIn
              ? claudeSignedInAs(status)
              : null;
  const finish = async () => {
    if (await perform('code', code.trim())) setCode('');
  };
  return (
    <Group title="Claude account">
      <Row
        id="claudeShare"
        title="Share on claude.ai"
        about={
          <>
            {line ? (
              <span className="claude-line">
                {(pending || phase !== null) && <span className="spin sm" />}
                {status?.signedIn && !pending && phase === null && <i className="cdot" />}
                {line}
              </span>
            ) : (
              'Sign in with Claude and each artifact an agent makes is published to claude.ai too, private until you share it. Only for artifacts: threads keep their own models.'
            )}
            {failed && (
              <span className="conn-err" role="status">
                {phase === null && !error
                  ? 'Signing in to Claude didn’t finish. Try again.'
                  : 'Couldn’t change your Claude sign-in. Try again.'}
              </span>
            )}
          </>
        }
      >
        {pending ? (
          <button
            className="btn sm ghost"
            type="button"
            disabled={phase !== null && phase !== 'begin'}
            onClick={() => void perform('cancel')}
          >
            Cancel
          </button>
        ) : status?.signedIn ? (
          <Switch
            on={publish}
            label="Publish artifacts to claude.ai"
            onChange={(on) =>
              void setConfig({ claudeArtifacts: { publish: on } }).catch(reportUnscoped)
            }
          />
        ) : (
          <button
            className="btn sm ring"
            type="button"
            disabled={!status || phase !== null}
            onClick={() => void perform('begin')}
          >
            Sign in with Claude
          </button>
        )}
      </Row>
      {pending && status?.url && !status.installing && (
        <div className="ord srow is-open">
          <form
            className="keyrow"
            onSubmit={(event) => {
              event.preventDefault();
              if (code.trim() && phase === null) void finish();
            }}
          >
            <label className="key">
              <Icon name="key" size={15} />
              <input
                value={code}
                placeholder="If the page shows a code, paste it here"
                aria-label="Claude sign-in code"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setCode(event.target.value)}
              />
            </label>
            <button className="btn sm pri" type="submit" disabled={!code.trim() || phase !== null}>
              {phase === 'code' ? (
                <>
                  <span className="spin sm" />
                  Checking
                </>
              ) : (
                'Finish'
              )}
            </button>
          </form>
          {page && (
            <span className="srow-note">
              Browser didn’t open?{' '}
              <button
                className="link"
                type="button"
                onClick={() => void openWebUrl(page).catch(reportUnscoped)}
              >
                Open the sign-in page
              </button>
            </span>
          )}
        </div>
      )}
      {status?.signedIn && !pending && (
        <Row
          id="claudeImport"
          title="Artifacts on claude.ai"
          about="Bring the ones you made there into Artifacts. Bringing one over again updates it."
        >
          <button className="btn sm ring" type="button" onClick={openClaudeImport}>
            Bring over…
          </button>
        </Row>
      )}
      {status?.signedIn && !pending && (
        <div className="ord srow">
          <div>
            <small>Signing out stops publishing, and signs Claude Code out on this computer.</small>
          </div>
          <button
            className="btn sm ghost"
            type="button"
            disabled={phase !== null}
            onClick={() => void perform('sign_out')}
          >
            Sign out of Claude
          </button>
        </div>
      )}
    </Group>
  );
}
