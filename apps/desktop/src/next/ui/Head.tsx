import type { ReactNode } from 'react';

/** A screen's header: its title and a line under it, tabs, and what sits at its right. */
export function Head({
  lead,
  title,
  meta,
  tabs,
  side,
}: {
  lead?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  tabs?: ReactNode;
  side?: ReactNode;
}) {
  return (
    <header className="th-head">
      {lead}
      <div>
        <div className="th-title crumb">{title}</div>
        {meta && <div className="th-meta">{meta}</div>}
      </div>
      {tabs}
      {side && <div className="th-side">{side}</div>}
    </header>
  );
}

/** A row of tabs; the one on is `value`. */
export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: readonly (readonly [T, string, number?])[];
  value: T;
  onChange(tab: T): void;
}) {
  return (
    <nav className="tabs" role="tablist" aria-label={label}>
      {tabs.map(([key, text, count]) => (
        <button
          key={key}
          className={`tab${value === key ? ' is-on' : ''}`}
          role="tab"
          aria-selected={value === key}
          type="button"
          onClick={() => onChange(key)}
        >
          {text}
          {count ? <b className="tab-n">{count}</b> : null}
        </button>
      ))}
    </nav>
  );
}

/** Where a thread stands, as the pill at a header's right. */
export function StatePill({
  tone,
  text,
  onClick,
  label,
}: {
  tone: 'live' | 'warn' | 'idle';
  text: string;
  /** A pill that opens what it counts. */
  onClick?: () => void;
  label?: string;
}) {
  const className = `state${tone === 'idle' ? ' is-idle' : tone === 'warn' ? ' is-warn' : ''}`;
  const inner = (
    <>
      {tone === 'live' && <span className="live" />}
      {tone === 'warn' && <span className="pdot is-wait" />}
      {text}
    </>
  );
  return onClick ? (
    <button className={`${className} is-btn`} type="button" aria-label={label} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <span className={className}>{inner}</span>
  );
}
