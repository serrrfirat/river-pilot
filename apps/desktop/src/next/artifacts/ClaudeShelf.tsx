import { useEffect, useMemo, useState } from 'react';
import { briefArchived, setBriefStates } from '../../briefState';
import type { ClaudeAccountStatus } from '../../ClaudeAccount';
import {
  changedAt,
  findClaudeCopies,
  listClaudeArtifacts,
  listClaudeArtifactsIfStale,
  listedAgo,
  openClaudeArtifact,
  useClaudeArtifacts,
  useClaudeCopies,
} from '../../claudeArtifacts';
import { reportUnscoped } from '../../report';
import type { PlanSummary } from '../../types';
import { go, openSettings } from '../data/route';
import { Icon } from '../ui/icons';
import { whenOf } from '../ui/time';

/** Whether Claude Code is signed in to a Claude account, once the host said. */
export const claudeSignedIn = (status: ClaudeAccountStatus | null) =>
  !!status?.signedIn && !status.pending;

/** Shows the user's claude.ai artifacts in the Artifacts tab. */
export const showClaudeArtifacts = () => go({ page: 'chief', tab: 'artifacts', claude: true });

/**
 * The Artifacts tab's "On claude.ai": the artifacts the user made on claude.ai, only to look at.
 * Each opens there, in their browser, where every kind shows as it should; nothing comes into
 * the library. The last listing shows at once; Claude Code lists them again once it is a few
 * minutes old, or on Refresh.
 */
export function ClaudeShelf({ status }: { status: ClaudeAccountStatus | null }) {
  const { artifacts, at, listing, failed } = useClaudeArtifacts();
  const signedIn = claudeSignedIn(status);
  useEffect(() => {
    if (signedIn) listClaudeArtifactsIfStale();
  }, [signedIn]);

  if (status && !signedIn)
    return (
      <div className="box">
        <div className="bx">
          <p className="empty">
            Sign in with Claude to see the artifacts you made on claude.ai.{' '}
            <button className="link" type="button" onClick={() => openSettings('models')}>
              Sign in from Settings
            </button>
          </p>
        </div>
      </div>
    );

  const again = () => void listClaudeArtifacts();
  return (
    <>
      <div className="tpls cai-tools">
        <span role="status" aria-live="polite">
          {listing
            ? 'Looking on claude.ai…'
            : failed && artifacts
              ? 'Couldn’t look again just now'
              : at !== null
                ? listedAgo(at)
                : ''}
        </span>
        <span className="grow" />
        <button
          className="selbtn sm"
          type="button"
          disabled={listing || !signedIn}
          aria-busy={listing}
          onClick={again}
        >
          {listing ? (
            <span className="spin" aria-hidden="true" />
          ) : (
            <Icon name="refresh" size={14} />
          )}
          <span>Refresh</span>
        </button>
      </div>
      {!artifacts ? (
        <div className="box">
          <div className="bx">
            <p className="empty">
              {failed ? (
                <>
                  Claude Code couldn’t list them just now.{' '}
                  <button className="link" type="button" onClick={again}>
                    Try again
                  </button>
                </>
              ) : (
                <span className="cai-wait">
                  <span className="spin" aria-hidden="true" />
                  Asking Claude Code for your claude.ai artifacts…
                </span>
              )}
            </p>
          </div>
        </div>
      ) : !artifacts.length ? (
        <div className="box">
          <div className="bx">
            <p className="empty">
              Nothing on claude.ai yet. The artifacts you make there show up here.
            </p>
          </div>
        </div>
      ) : (
        <div className="box">
          <ul className="bx brs cai-list" aria-label="Your artifacts on claude.ai">
            {artifacts.map((artifact) => (
              <li key={artifact.url}>
                <button
                  className="br cai-r"
                  type="button"
                  title="Opens on claude.ai"
                  onClick={() => openClaudeArtifact(artifact)}
                >
                  <b>{artifact.title}</b>
                  <small className="when">{changedAt(artifact.updated, whenOf)}</small>
                  <Icon name="external" size={14} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

const copiesWord = (n: number) => `${n} ${n === 1 ? 'copy' : 'copies'}`;

/**
 * The copies an earlier River Pilot brought over from claude.ai, still in the library: one
 * click archives them all, and Undo takes them out again. Archived, they stay under Archived;
 * their pages stay on claude.ai, listed under On claude.ai.
 */
export function ClaudeCopies({ summaries }: { summaries: readonly PlanSummary[] }) {
  const copies = useClaudeCopies();
  const [archived, setArchived] = useState<readonly PlanSummary[] | null>(null);
  useEffect(() => {
    void findClaudeCopies();
  }, []);
  const left = useMemo(() => {
    const ids = new Set(copies?.map((copy) => copy.id));
    return summaries.filter(
      (brief) => ids.has(brief.id) && !brief.trashed && !briefArchived(brief),
    );
  }, [copies, summaries]);
  if (archived?.length)
    return (
      <div className="cai-copies" role="status">
        <span>
          Archived <b>{copiesWord(archived.length)}</b>. They stay under Archived.
        </span>
        <button
          className="btn sm ghost"
          type="button"
          onClick={() => {
            void setBriefStates(archived, { archived: false }).catch(reportUnscoped);
            setArchived(null);
          }}
        >
          Undo
        </button>
      </div>
    );
  if (!left.length) return null;
  return (
    <div className="cai-copies" role="status">
      <span>
        An earlier version copied <b>{copiesWord(left.length)}</b> of your claude.ai artifacts in
        here. The originals stay on claude.ai.
      </span>
      <button
        className="btn sm ring"
        type="button"
        onClick={() => {
          setArchived(left);
          void setBriefStates(left, { archived: true }).catch(reportUnscoped);
        }}
      >
        Archive the copies
      </button>
    </div>
  );
}
