import { createContext, useContext, type ReactNode } from 'react';
import { Icon } from '../ui/icons';

/** The setting a search result points at, lit for a moment where it is. */
export const SettingsContext = createContext<string | null>(null);

export function Group({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="box set-g">
      <header>
        {title}
        {aside ? <span>{aside}</span> : null}
      </header>
      <div className="bx">{children}</div>
    </section>
  );
}

export function Row({
  id,
  title,
  about,
  children,
}: {
  id: string;
  title: ReactNode;
  about?: ReactNode;
  children?: ReactNode;
}) {
  const highlight = useContext(SettingsContext);
  return (
    <div className={`ord srow${highlight === id ? ' is-hi' : ''}`} data-setting={id}>
      <div>
        <b>{title}</b>
        {about && <small>{about}</small>}
      </div>
      {children}
    </div>
  );
}

export function Switch({
  on,
  label,
  onChange,
}: {
  on: boolean;
  label: string;
  onChange(on: boolean): void;
}) {
  return (
    <button
      className={`switch${on ? ' is-on' : ''}`}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
    >
      <i />
    </button>
  );
}

export function Select<T extends string>({
  value,
  options,
  label,
  disabled,
  onChange,
}: {
  value: T;
  options: readonly (readonly [T, string])[];
  label: string;
  disabled?: boolean;
  onChange(value: T): void;
}) {
  return (
    <span className="selw">
      <select
        className="sel"
        value={value}
        aria-label={label}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
      <Icon name="down" size={14} />
    </span>
  );
}
