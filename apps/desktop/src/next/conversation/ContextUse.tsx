import { triggerFor } from '../../ContextUsage';
import type { Config, Skill, Thread, ThreadStats } from '../../types';
import { send } from '../data/actions';
import { report } from '../../report';
import { modelLabel } from '../ui/models';
import { Icon } from '../ui/icons';

/**
 * How much of the model's context a thread uses: a ring by Send, and the
 * popover it opens with what fills it, when it compacts, and Compact now.
 * Only the provider's own count is drawn; an estimate shows no share.
 */

/** The provider's count of the context, or nothing while there is only an estimate. */
export function measured(stats: ThreadStats | undefined) {
  const usage = stats?.usage;
  return usage && !usage.estimated && usage.window > 0 ? usage : null;
}

const PARTS: { key: keyof NonNullable<ThreadStats['context']>; label: string }[] = [
  { key: 'system', label: 'System prompt' },
  { key: 'tools', label: 'Tools' },
  { key: 'projectDocs', label: 'Instruction files' },
  { key: 'skills', label: 'Skills list' },
  { key: 'summary', label: 'Summary of the older part' },
  { key: 'conversation', label: 'Conversation' },
];

/** Tokens the way people say them: 840, 12.4k, 142k, 1.2M. */
export function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (count >= 100_000) return `${Math.round(count / 1000)}k`;
  if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(count);
}

/** The ring by Send: filled to the share of the window the last response used. */
export function ContextButton({
  stats,
  open,
  onClick,
}: {
  stats: ThreadStats | undefined;
  open: boolean;
  onClick(): void;
}) {
  const usage = measured(stats);
  const percent = usage ? Math.min(100, Math.round((usage.used / usage.window) * 100)) : null;
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  return (
    <button
      className={`ctx-btn ring7${open ? ' is-on' : ''}`}
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={percent === null ? 'Context' : `Context: ${percent}% used`}
      title="Context used"
      onClick={onClick}
    >
      <svg className="ring-i" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle
          cx="9"
          cy="9"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="2.2"
        />
        {percent !== null && (
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={`${(circumference * percent) / 100} ${circumference}`}
            transform="rotate(-90 9 9)"
          />
        )}
      </svg>
      {percent !== null && <span>{percent}%</span>}
    </button>
  );
}

/** What fills the context, when it compacts on its own, and the way to compact it now. */
export function ContextPop({
  thread,
  stats,
  config,
  compact,
  skills,
  onSkills,
  onDone,
}: {
  thread: Thread;
  stats: ThreadStats | undefined;
  config: Config;
  /** The thread's compact skill, when it has one. */
  compact: Skill | undefined;
  /** The thread's skills in one line, such as "12 skills · 3 loaded". */
  skills: string;
  onSkills(): void;
  onDone(): void;
}) {
  const usage = measured(stats);
  const model = modelLabel(thread.model || config.defaultModel, config).name;
  const breakdown = stats?.context;
  const sum = breakdown ? PARTS.reduce((total, part) => total + breakdown[part.key], 0) : 0;
  // Each part is an estimate; scaled so the parts add up to the provider's count.
  const scale = usage && sum > 0 ? usage.used / sum : 0;
  const rows =
    usage && breakdown
      ? PARTS.map((part) => ({ ...part, size: Math.round(breakdown[part.key] * scale) })).filter(
          (part) => part.size > 0,
        )
      : [];
  const at = usage ? Math.round((triggerFor(config, usage) / usage.window) * 100) : null;
  const compactions = stats?.compactions ?? 0;
  return (
    <div className="pop ctx-pop" role="dialog" aria-label="Context">
      {usage ? (
        <>
          <b>
            {tokens(usage.used)} of {tokens(usage.window)} tokens
          </b>
          <small>
            {model ? `${model} · ` : ''}compacts on its own at {at}%
          </small>
          {rows.length > 0 && (
            // Each bar is the part's share of what is used, so the parts compare at a glance.
            <div className="ctx-rows">
              {rows.map((row) => (
                <div className="ctx-row" key={row.key}>
                  <span>{row.label}</span>
                  <span className="ctx-seg">
                    <i style={{ width: `${Math.min(100, (row.size / usage.used) * 100)}%` }} />
                  </span>
                  <b>{tokens(row.size)}</b>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <b>No reading yet</b>
          <small>The share shows after the model’s first answer in this thread.</small>
        </>
      )}
      {compact && (
        <button
          className="btn sm ring ctx-now"
          type="button"
          disabled={!!thread.compacting}
          onClick={() => {
            onDone();
            send(thread, `/${compact.name}`, { skills: [compact] }).catch((error: unknown) =>
              report(error, thread.id),
            );
          }}
        >
          {thread.compacting ? 'Compacting…' : 'Compact now'}
        </button>
      )}
      <p className="pop-note">
        {compactions > 0
          ? `Compacted ${compactions === 1 ? 'once' : `${compactions} times`}. The saved history is whole; the model reads a summary of the older part.`
          : 'Compacting keeps the saved history whole. The model gets a summary of the older part.'}
      </p>
      <button className="ctx-sk" type="button" onClick={onSkills}>
        <Icon name="slash" size={15} />
        <span>Skills</span>
        <small>{skills}</small>
        <Icon name="right" size={14} />
      </button>
    </div>
  );
}
