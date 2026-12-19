import { getVersion } from '@tauri-apps/api/app';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { openFileDialog } from '../../fileDialog';
import { useHosts } from '../../hosts';
import { useModelCatalog } from '../../model-catalog';
import { modelEfforts, modelParts } from '../../models';
import { reportUnscoped } from '../../report';
import { chooseThemeMode, useThemeMode } from '../../themeMode';
import { setConfig } from '../data/actions';
import { closeSettings, openSettings, type SettingsPage } from '../data/route';
import { useApp } from '../data/store';
import { shortPath } from '../pages/ProjectsPage';
import { openSurface } from '../surface';
import { Head } from '../ui/Head';
import { Icon } from '../ui/icons';
import { SETTINGS_INDEX, SETTINGS_PAGES } from './pages';

const save = (patch: Record<string, unknown>) => void setConfig(patch).catch(reportUnscoped);

/**
 * Settings: a full panel of six pages, saved as the user changes them.
 * Search finds a setting on any page. A sentence to the Chief of Staff
 * changes one too.
 */
export function SettingsPanel({ page }: { page: SettingsPage }) {
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState<string | null>(null);
  const text = query.trim().toLowerCase();
  const hits = useMemo(
    () =>
      text
        ? SETTINGS_INDEX.filter(([, group, , label, words]) =>
            `${label} ${group} ${words}`.toLowerCase().includes(text),
          )
        : [],
    [text],
  );
  useEffect(() => {
    if (!highlight) return;
    document
      .querySelector(`.rp [data-setting="${highlight}"]`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const timer = setTimeout(() => setHighlight(null), 1600);
    return () => clearTimeout(timer);
  }, [highlight, page]);
  const [, title, , about] = SETTINGS_PAGES.find(([key]) => key === page) ?? SETTINGS_PAGES[0];
  return (
    <div className="settings-panel">
      <Head
        title="Settings"
        meta="Saved as you change them, on this computer"
        side={
          <button
            className="sq-btn"
            type="button"
            aria-label="Close Settings"
            onClick={closeSettings}
          >
            <Icon name="x" size={16} stroke={2} />
          </button>
        }
      />
      <div className="set">
        <nav className="set-nav" aria-label="Settings pages">
          <label className={`set-q${query ? ' is-on' : ''}`}>
            <Icon name="search" size={15} />
            <input
              value={query}
              placeholder="Search settings"
              aria-label="Search settings"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery('');
                }
              }}
            />
            {query && (
              <button
                className="rs-x"
                type="button"
                aria-label="Clear the search"
                onClick={() => setQuery('')}
              >
                <Icon name="x" size={13} stroke={2.2} />
              </button>
            )}
          </label>
          {SETTINGS_PAGES.map(([key, label, icon]) => {
            const on = !text && page === key;
            return (
              <button
                key={key}
                className={`set-pg${on ? ' is-on' : ''}`}
                type="button"
                aria-current={on ? 'page' : undefined}
                onClick={() => {
                  setQuery('');
                  openSettings(key);
                }}
              >
                <Icon name={icon} size={16} />
                <span>{label}</span>
              </button>
            );
          })}
          <About />
        </nav>
        <div className="set-main">
          <div className="set-col">
            {text ? (
              <>
                <header className="page-h">
                  <h2>
                    {hits.length
                      ? `${hits.length} ${hits.length === 1 ? 'setting matches' : 'settings match'}`
                      : 'Nothing matches'}
                  </h2>
                  <p>
                    {hits.length
                      ? `For “${query.trim()}”, on every page.`
                      : `No setting is called “${query.trim()}”. Your Chief of Staff can still change it, or tell you where it is.`}
                  </p>
                </header>
                {hits.length > 0 && (
                  <div className="box">
                    <div className="bx">
                      {hits.map(([target, group, key, label]) => (
                        <button
                          key={`${target}:${key}`}
                          className="set-hit"
                          type="button"
                          onClick={() => {
                            setQuery('');
                            openSettings(target);
                            setHighlight(key);
                          }}
                        >
                          <b>{label}</b>
                          <small>
                            {SETTINGS_PAGES.find(([each]) => each === target)?.[1]} · {group}
                          </small>
                          <Icon name="right" size={14} stroke={2} />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                <header className="page-h">
                  <h2>{title}</h2>
                  <p>{about}</p>
                </header>
                <SettingsContext.Provider value={highlight}>
                  {page === 'general' && <General />}
                  {page === 'models' && <Models />}
                  {page === 'agents' && <Agents />}
                  {page === 'computers' && <Computers />}
                  {page === 'look' && <Look />}
                  {page === 'privacy' && <Privacy />}
                </SettingsContext.Provider>
              </>
            )}
            <p className="set-words">
              <Icon name="message" size={14} />
              <span>
                Or say it to your Chief of Staff, like “use high effort for reviews”. It changes the
                setting for you.
              </span>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

const SettingsContext = createContext<string | null>(null);

function Group({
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

function Row({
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

function Switch({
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

function Select<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T;
  options: readonly (readonly [T, string])[];
  label: string;
  onChange(value: T): void;
}) {
  return (
    <span className="selw">
      <select
        className="sel"
        value={value}
        aria-label={label}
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

function General() {
  const config = useApp((state) => state.config);
  const home = useApp((state) => state.home);
  // What is typed in the branch prefix box until it saves on blur.
  const [typed, setTyped] = useState<string | null>(null);
  const prefix = typed ?? config.worktrees.branchPrefix;
  const notify = config.notifications;
  return (
    <>
      <Group title="Projects">
        <Row
          id="folder"
          title="Projects folder"
          about="New threads start here unless they belong to a project. New clones go here too."
        >
          <span className="ctl2">
            <span className="set-path mono">
              {config.defaultWorkspace ? shortPath(config.defaultWorkspace, home) : 'None yet'}
            </span>
            <button
              className="btn sm ring"
              type="button"
              onClick={() =>
                void openFileDialog({
                  directory: true,
                  title: 'Projects folder',
                  defaultPath: config.defaultWorkspace || undefined,
                }).then((path) => {
                  if (path) save({ defaultWorkspace: path });
                }, reportUnscoped)
              }
            >
              Change…
            </button>
          </span>
        </Row>
        <Row
          id="worktrees"
          title="Worktrees"
          about="Each task works in its own copy of the project."
        >
          <Select
            label="Where worktrees go"
            value={config.worktrees.location === 'managed' ? 'managed' : 'adjacent'}
            options={[
              ['adjacent', 'Beside the project'],
              ['managed', 'In River Pilot’s own folder'],
            ]}
            onChange={(location) => save({ worktrees: { location } })}
          />
        </Row>
        <Row id="prefix" title="Branch prefix" about="Every task’s branch starts with it.">
          <input
            className="fld mono"
            value={prefix}
            aria-label="Branch prefix"
            spellCheck={false}
            onChange={(event) => setTyped(event.target.value)}
            onBlur={() => {
              setTyped(null);
              if (prefix !== config.worktrees.branchPrefix)
                save({ worktrees: { branchPrefix: prefix } });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
        </Row>
        <Row
          id="cleanup"
          title="Clean up after a merge"
          about="A task’s worktree goes once its pull request merged and its threads idled. Its branch stays."
        >
          <Switch
            on={!!config.worktreeCleanup?.merged}
            label="Clean up after a merge"
            onChange={(merged) => save({ worktreeCleanup: { merged } })}
          />
        </Row>
      </Group>
      <Group title="Notifications">
        <Row id="nDone" title="When a thread finishes">
          <Switch
            on={notify.onIdle}
            label="When a thread finishes"
            onChange={(onIdle) => save({ notifications: { onIdle } })}
          />
        </Row>
        <Row id="nWait" title="When something needs you">
          <Switch
            on={notify.onWaiting}
            label="When something needs you"
            onChange={(onWaiting) => save({ notifications: { onWaiting } })}
          />
        </Row>
        <Row id="nFail" title="When a turn fails" about="Its agent sees the error either way.">
          <Switch
            on={notify.onFailed}
            label="When a turn fails"
            onChange={(onFailed) => save({ notifications: { onFailed } })}
          />
        </Row>
      </Group>
      <Group title="This computer">
        <Row
          id="awake"
          title="Keep the computer awake while agents work"
          about="Closing the lid still sleeps it."
        >
          <Switch
            on={config.keepAwake}
            label="Keep the computer awake while agents work"
            onChange={(keepAwake) => save({ keepAwake })}
          />
        </Row>
        <Row
          id="toolOut"
          title="Search finds tool output too"
          about="What commands printed becomes searchable. The index grows several times larger."
        >
          <Switch
            on={config.search.toolOutput}
            label="Search finds tool output too"
            onChange={(toolOutput) => save({ search: { toolOutput } })}
          />
        </Row>
        <Row
          id="daily"
          title="Daily page"
          about="One list for today that you and every thread can read and tick."
        >
          <Switch on={config.daily} label="Daily page" onChange={(daily) => save({ daily })} />
        </Row>
      </Group>
      <Group title="App">
        <Row
          id="classic"
          title="Use the classic app"
          about="The app as it was, with every setting it has. Come back here from its ⌘K."
        >
          <button
            className="btn sm ring"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Switch
          </button>
        </Row>
      </Group>
    </>
  );
}

const EFFORT_WORDS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};
const effortWord = (effort: string) =>
  EFFORT_WORDS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);

function Models() {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config);
  const list = 'list' in catalog ? catalog.list : undefined;
  const models = list?.models ?? [];
  const options = (current: string, none?: string) => {
    const rows: [string, string][] = models.map((model) => {
      const parts = modelParts(list, model.id);
      return [model.id, `${parts.name}${parts.provider ? ` · ${parts.provider}` : ''}`];
    });
    if (current && !rows.some(([id]) => id === current))
      rows.unshift([current, modelParts(list, current).name]);
    if (none !== undefined) rows.unshift(['', none]);
    return rows;
  };
  const efforts = modelEfforts(config.defaultModel);
  const counts = new Map<string, number>();
  for (const model of models)
    if (model.provider) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
  return (
    <>
      <Group title="Your providers" aside={`${config.providers.length} connected`}>
        {config.providers.map((provider) => (
          <Row
            key={provider.id}
            id="providers"
            title={
              <span className="pa-top">
                <span className="tile">
                  {(provider.name ?? provider.id).charAt(0).toUpperCase()}
                </span>
                <span>{provider.name ?? provider.id}</span>
              </span>
            }
            about={
              provider.api === 'claude-code'
                ? 'Your own Claude Code on this computer, signed in by Claude Code itself'
                : `${provider.baseUrl}${counts.get(provider.id) ? ` · ${counts.get(provider.id)} models` : ''}`
            }
          />
        ))}
        <Row
          id="providers-add"
          title="Add or change a provider"
          about="Keys, sign-ins and custom URLs are in the classic Settings for now."
        >
          <button
            className="btn sm ring"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Open the classic Settings
          </button>
        </Row>
      </Group>
      <Group title="New threads">
        <Row
          id="model"
          title="Model"
          about="A thread can use another one: pick it by Send, or ask your Chief of Staff."
        >
          <Select
            label="Model for new threads"
            value={config.defaultModel}
            options={options(config.defaultModel)}
            onChange={(defaultModel) => save({ defaultModel })}
          />
        </Row>
        {efforts.length > 0 && (
          <Row id="effort" title="Effort" about="How long a model thinks before it answers.">
            <Select
              label="Effort"
              value={config.defaultEffort}
              options={efforts.map((effort) => [effort, effortWord(effort)] as const)}
              onChange={(defaultEffort) => save({ defaultEffort })}
            />
          </Row>
        )}
        <Row
          id="reviewer"
          title="Reviews"
          about="The reviewer checks a branch before its pull request opens."
        >
          <Select
            label="Model for reviews"
            value={config.review.model}
            options={options(config.review.model, 'Same as the thread')}
            onChange={(model) => save({ review: { model } })}
          />
        </Row>
      </Group>
      <Group title="Web search">
        <Row id="web" title="Web search" about="Agents look things up when a task needs it.">
          <Select
            label="Web search"
            value={config.webSearchMode?.mode ?? 'hosted'}
            options={[
              ['hosted', 'Through each model’s provider'],
              ['serper', 'Serper, with your key'],
              ['none', 'Off'],
            ]}
            onChange={(mode) => save({ webSearchMode: { mode } })}
          />
        </Row>
      </Group>
    </>
  );
}

function Agents() {
  const config = useApp((state) => state.config);
  const memory = config.memory;
  return (
    <>
      <Group title="Ask me before">
        <Row id="edits" title="File edits" about="Inside the project’s worktree.">
          <Select
            label="File edits"
            value={config.policy.edits}
            options={[
              ['auto', 'Run without asking'],
              ['ask', 'Ask first'],
            ]}
            onChange={(edits) => save({ policy: { edits } })}
          />
        </Row>
        <Row id="shell" title="Shell commands" about="Inside the project’s worktree.">
          <Select
            label="Shell commands"
            value={config.policy.shell}
            options={[
              ['auto', 'Run without asking'],
              ['ask', 'Ask first'],
            ]}
            onChange={(shell) => save({ policy: { shell } })}
          />
        </Row>
      </Group>
      {memory && (
        <Group title="Memory">
          <Row
            id="memOn"
            title="Memory"
            about="What you ask it to remember, every thread sees on its next step."
          >
            <Switch
              on={memory.enabled}
              label="Memory"
              onChange={(enabled) => save({ memory: { enabled } })}
            />
          </Row>
          <Row
            id="memLearn"
            title="Learn from conversations"
            about="It reads the day’s threads and proposes what a later one would need."
          >
            <Switch
              on={memory.inference.enabled}
              label="Learn from conversations"
              onChange={(enabled) => save({ memory: { inference: { enabled } } })}
            />
          </Row>
          <Row
            id="memAuto"
            title="Let Memory decide"
            about="It keeps, improves or retires memories without asking you."
          >
            <Switch
              on={!!config.memoryAgent?.autonomous}
              label="Let Memory decide"
              onChange={(autonomous) => save({ memoryAgent: { autonomous } })}
            />
          </Row>
        </Group>
      )}
      <Group title="Artifacts">
        <Row
          id="rich"
          title="Pages, not plain text"
          about="Threads write artifacts as pages with diagrams and tables."
        >
          <Switch
            on={config.briefs?.richHtml ?? true}
            label="Pages, not plain text"
            onChange={(richHtml) => save({ briefs: { richHtml } })}
          />
        </Row>
        <Row
          id="replies"
          title="Pages can reply to their thread"
          about="Buttons on a page send to the thread that wrote it."
        >
          <Switch
            on={config.pageReplies}
            label="Pages can reply to their thread"
            onChange={(pageReplies) => save({ pageReplies })}
          />
        </Row>
      </Group>
    </>
  );
}

function Computers() {
  const hosts = useHosts();
  const config = useApp((state) => state.config);
  return (
    <>
      <Group
        title="Other computers"
        aside={hosts.hosts.length ? `${hosts.hosts.length} linked` : undefined}
      >
        <Row
          id="self"
          title={
            <span className="pa-top">
              <span className="ord-i">
                <Icon name="laptop" size={16} />
              </span>
              <span>{hosts.self.name || 'This computer'}</span>
            </span>
          }
          about="This computer"
        />
        {hosts.hosts.map((link) => (
          <Row
            key={link.id ?? link.name}
            id="hosts"
            title={
              <span className="pa-top">
                <span className="ord-i">
                  <Icon name="laptop" size={16} />
                </span>
                <span>
                  {link.daemon?.name ?? link.name}
                  {hosts.config.defaultHost === link.name && (
                    <span className="badge xs">Default</span>
                  )}
                </span>
              </span>
            }
            about={
              link.state === 'connected'
                ? `Linked${link.rttMs ? ` · ${Math.round(link.rttMs)} ms` : ''}`
                : link.state === 'incompatible'
                  ? 'Needs River Pilot installed or updated'
                  : 'Connecting'
            }
          />
        ))}
        <Row
          id="hosts-add"
          title="Link a computer"
          about="River Pilot installs itself there over SSH and links back. For now, link one in the classic Settings."
        >
          <button
            className="btn sm ring"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Open the classic Settings
          </button>
        </Row>
      </Group>
      <Group title="Phones">
        <Row
          id="phones"
          title="Allow phones to connect"
          about="Off until you turn it on. A phone you pair sees your threads and works in them, encrypted end to end. Pair one from the classic Settings for now."
        >
          <Switch
            on={!!config.phones?.enabled}
            label="Allow phones to connect"
            onChange={(enabled) => save({ phones: { enabled } })}
          />
        </Row>
      </Group>
    </>
  );
}

const SHORTCUTS: readonly (readonly [string, string])[] = [
  ['Go to, do, or ask', '⌘K'],
  ['New thread', '⌘N'],
  ['Search every thread', '⌘⇧F'],
  ['Chief of Staff, Needs you, Projects', '⌘1 ⌘2 ⌘3'],
  ['Back and forward', '⌘[ ⌘]'],
  ['Settings', '⌘,'],
  ['Send', '↵'],
  ['Send after this turn', 'Tab'],
  ['New line', '⇧↵'],
];

function Look() {
  const mode = useThemeMode();
  const config = useApp((state) => state.config);
  const chat = config.chat?.fontSize ?? 14;
  const code = config.editor.fontSize;
  return (
    <>
      <Group title="Look">
        <Row id="mode" title="Appearance">
          <div className="seg" role="group" aria-label="Appearance">
            {(
              [
                ['light', 'Light'],
                ['dark', 'Dark'],
                [null, 'Match the system'],
              ] as const
            ).map(([key, text]) => (
              <button
                key={text}
                className={mode === key ? 'is-on' : ''}
                type="button"
                aria-pressed={mode === key}
                onClick={() => chooseThemeMode(key)}
              >
                {text}
              </button>
            ))}
          </div>
        </Row>
        <Row id="text" title="Text size" about="For messages and documents.">
          <Select
            label="Text size"
            value={String(chat)}
            options={['13', '14', '15', '16', '17'].map((size) => [size, `${size} px`] as const)}
            onChange={(size) => save({ chat: { fontSize: Number(size) } })}
          />
        </Row>
        <Row id="code" title="Code size" about="For diffs, commands and files.">
          <Select
            label="Code size"
            value={String(code)}
            options={['12', '13', '14', '15'].map((size) => [size, `${size} px`] as const)}
            onChange={(size) => save({ editor: { fontSize: Number(size) } })}
          />
        </Row>
      </Group>
      <Group title="Keyboard">
        {SHORTCUTS.map(([title, keys]) => (
          <Row key={title} id="keys" title={title}>
            <span className="keys">
              <kbd>{keys}</kbd>
            </span>
          </Row>
        ))}
      </Group>
    </>
  );
}

function Privacy() {
  const config = useApp((state) => state.config);
  const hosts = useHosts();
  const [version, setVersion] = useState('');
  useEffect(() => {
    getVersion().then(setVersion, () => {});
  }, []);
  const providerNames = config.providers.map((provider) => provider.name ?? provider.id);
  return (
    <>
      <Group title="Where your data goes">
        <Row
          id="data"
          title={providerNames.length ? providerNames.join(', ') : 'No provider yet'}
          about="Your messages, and what agents read to answer them, go to the provider of each thread’s model."
        />
        <Row
          id="webData"
          title="Web search"
          about="What an agent searches for goes to its model’s provider, or to Serper if you chose it."
        />
        {hosts.hosts.length > 0 && (
          <Row
            id="hostsData"
            title={hosts.hosts.map((link) => link.daemon?.name ?? link.name).join(', ')}
            about="Threads you send to another computer are copied there over SSH or Iroh."
          />
        )}
        <Row
          id="telemetry"
          title="River Pilot itself"
          about="Sends no telemetry and no usage data from this computer."
        >
          <span className="badge ok">
            <Icon name="check" size={12} stroke={2.4} />
            None
          </span>
        </Row>
      </Group>
      <Group title="Updates">
        <Row
          id="updates"
          title="Check for updates automatically"
          about="From GitHub releases. GitHub sees your IP address and app version."
        >
          <Switch
            on={!!config.updates?.automatic}
            label="Check for updates automatically"
            onChange={(automatic) => save({ updates: { automatic, asked: true } })}
          />
        </Row>
        {version && <Row id="version" title={`River Pilot ${version}`} />}
      </Group>
      <Group title="Delete">
        <Row
          id="delete"
          title="Delete all local history"
          about="Threads, messages and artifacts on this computer. Projects, their files and your settings stay. It’s in the classic Settings, where it asks you first."
        >
          <button
            className="btn sm ring danger"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Open the classic Settings
          </button>
        </Row>
      </Group>
    </>
  );
}

function About() {
  return (
    <div className="set-about">
      <b>River Pilot</b>
      <small>The new app, beside the classic one</small>
    </div>
  );
}
