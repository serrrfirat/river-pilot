import { getVersion } from '@tauri-apps/api/app';
import { useEffect, useMemo, useState } from 'react';
import { openFileDialog } from '../../fileDialog';
import { useHosts } from '../../hosts';
import { useModelCatalog } from '../../model-catalog';
import { modelEfforts, modelParts } from '../../models';
import { reportUnscoped } from '../../report';
import { chooseThemeMode, useThemeMode } from '../../themeMode';
import { ACCENTS, chooseAccent, useAccent } from '../ui/accent';
import { setConfig } from '../data/actions';
import { closeSettings, openSettings, type SettingsPage } from '../data/route';
import { useApp } from '../data/store';
import { chooseWorkView, useWorkView } from '../data/workView';
import { effortWord } from '../ui/models';
import { shortPath } from '../ui/path';
import { openImport } from '../pages/ImportSheet';
import { openSurface } from '../surface';
import { Head } from '../ui/Head';
import { Icon } from '../ui/icons';
import { ClaudeShare } from './ClaudeShare';
import { ComputersGroups } from './ComputersPage';
import { PhonesGroup } from './PhonesPage';
import { ConnectorsPage } from './ConnectorsPage';
import { ProvidersFor } from './ProvidersPage';
import { UsagePage } from './UsagePage';
import { DeleteRows, UpdateRows } from './PrivacyParts';
import { SETTINGS_INDEX, SETTINGS_PAGES } from './pages';
import { Group, Row, Select, SettingsContext, Switch } from './parts';
import { VoiceCalls } from '../voice/VoiceCalls';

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
                  {page === 'usage' && <UsagePage />}
                  {page === 'connectors' && <ConnectorsPage />}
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
        <Row
          id="import"
          title="Sessions from Claude Code and Codex"
          about="Bring them over as threads, each in the project it ran in, with its whole history."
        >
          <button className="btn sm ring" type="button" onClick={openImport}>
            Bring over…
          </button>
        </Row>
      </Group>
      {config.progressUpdates && (
        <Group title="Chief of Staff">
          <Row
            id="progress"
            title="Updates from your Chief of Staff"
            about="When it has been quiet while work goes on. Less often while you’re away, and never with a sound."
          >
            <Select
              label="Updates from your Chief of Staff"
              value={String(config.progressUpdates.everyMinutes)}
              options={updateChoices(config.progressUpdates.everyMinutes)}
              onChange={(minutes) => save({ progressUpdates: { everyMinutes: Number(minutes) } })}
            />
          </Row>
        </Group>
      )}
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

/** How often the Chief speaks up, with the time the file names when it is none of these. */
function updateChoices(current: number): [string, string][] {
  const minutes = [15, 30, 60];
  if (current && !minutes.includes(current)) minutes.push(current);
  minutes.sort((a, b) => a - b);
  return [
    ...minutes.map((each): [string, string] => [
      String(each),
      each === 60 ? 'Every hour' : `Every ${each} minutes`,
    ]),
    ['0', 'Only results and questions'],
  ];
}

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
  return (
    <>
      <ProvidersFor />
      <ClaudeShare />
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
      <VoiceCalls models={options('')} />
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
  return (
    <>
      <ComputersGroups />
      <PhonesGroup />
    </>
  );
}

const SHORTCUTS: readonly (readonly [string, string])[] = [
  ['Go to, do, or ask', '⌘K'],
  ['New thread', '⌘N'],
  ['Search every thread', '⌘⇧F'],
  ['Chief of Staff, Needs you', '⌘1 ⌘2'],
  ['Back and forward', '⌘[ ⌘]'],
  ['Hide or show the sidebar', '⌘B'],
  ['Fold the artifact away, or back', '⌘⌥B'],
  ['Settings', '⌘,'],
  ['Send', '↵'],
  ['New line', '⇧↵'],
];

function Look() {
  const mode = useThemeMode();
  const accent = useAccent();
  const work = useWorkView();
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
        <Row id="accent" title="Accent" about="The Chief of Staff, and the app’s few highlights.">
          <div className="swatches" role="radiogroup" aria-label="Accent">
            {ACCENTS.map(({ key: value, name, swatch }) => (
              <button
                key={value}
                className={`swatch${accent === value ? ' is-on' : ''}`}
                type="button"
                role="radio"
                aria-checked={accent === value}
                aria-label={name}
                title={name}
                style={{ background: swatch }}
                onClick={() => chooseAccent(value)}
              />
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
      <Group title="Conversations">
        <Row
          id="work"
          title="Show the work"
          about="Only what it’s doing: one line while it works, and an answer’s steps open from the answer."
        >
          <div className="seg" role="group" aria-label="Show the work">
            {(
              [
                ['lite', 'Only what it’s doing'],
                ['steps', 'Every step'],
              ] as const
            ).map(([key, text]) => (
              <button
                key={key}
                className={work === key ? 'is-on' : ''}
                type="button"
                aria-pressed={work === key}
                onClick={() => chooseWorkView(key)}
              >
                {text}
              </button>
            ))}
          </div>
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
        <UpdateRows version={version} />
      </Group>
      <Group title="Delete">
        <DeleteRows />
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
