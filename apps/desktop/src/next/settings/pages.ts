import type { SettingsPage } from '../data/route';
import type { IconName } from '../ui/icons';

/** Settings' seven pages, in order: key, title, icon, and what each holds. */
export const SETTINGS_PAGES: readonly (readonly [SettingsPage, string, IconName, string])[] = [
  ['general', 'General', 'gear', 'Where projects live, what tells you things, and this computer.'],
  ['models', 'Models', 'cpu', 'Your providers, and the model each new thread starts with.'],
  [
    'connectors',
    'Connectors',
    'plug',
    'Where your team works. Agents read issues, docs and errors there, signed in once on this computer.',
  ],
  [
    'agents',
    'Agents',
    'shield',
    'What they ask you first, what they remember, and the pages they write.',
  ],
  [
    'computers',
    'Computers and phones',
    'laptop',
    'Other computers that run threads for you, and phones that follow them.',
  ],
  ['look', 'Look and keys', 'sun', 'Light or dark, text size, and the shortcuts.'],
  ['privacy', 'Privacy', 'lock', 'Where your data goes, updates, and deleting.'],
];

/** Every setting by name, for the search: page, group, key, label, other words it answers to. */
export const SETTINGS_INDEX: readonly (readonly [SettingsPage, string, string, string, string])[] =
  [
    ['general', 'Projects', 'folder', 'Projects folder', 'clone root workspace default folder'],
    ['general', 'Projects', 'worktrees', 'Worktrees', 'task copy branch location'],
    ['general', 'Projects', 'prefix', 'Branch prefix', 'branch name'],
    ['general', 'Projects', 'cleanup', 'Clean up after a merge', 'worktree remove delete'],
    ['general', 'Notifications', 'nDone', 'When a thread finishes', 'notify alert done idle'],
    ['general', 'Notifications', 'nWait', 'When something needs you', 'notify alert input waiting'],
    ['general', 'Notifications', 'nFail', 'When a turn fails', 'notify alert error'],
    [
      'general',
      'This computer',
      'awake',
      'Keep the computer awake while agents work',
      'sleep power',
    ],
    ['general', 'This computer', 'toolOut', 'Search finds tool output too', 'index search'],
    ['general', 'This computer', 'daily', 'Daily page', 'today list'],
    ['general', 'App', 'classic', 'Use the classic app', 'old previous switch back'],
    ['models', 'Your providers', 'providers', 'Providers', 'api key sign in connect'],
    [
      'models',
      'Add another',
      'providers-add',
      'Add a provider',
      'openai anthropic openrouter google ollama lm studio claude code chatgpt custom url key',
    ],
    ['models', 'New threads', 'model', 'Model for new threads', 'default model'],
    ['models', 'New threads', 'effort', 'Effort', 'reasoning thinking'],
    ['models', 'New threads', 'reviewer', 'Reviews', 'reviewer model'],
    ['models', 'Web search', 'web', 'Web search', 'search serper hosted'],
    ['connectors', 'Connected', 'connected', 'Your connectors', 'mcp linear notion signed in'],
    [
      'connectors',
      'Add another',
      'addConnector',
      'Add a connector',
      'github basecamp jira confluence sentry linear notion mcp server url token oauth',
    ],
    [
      'connectors',
      'What agents may do',
      'connChanges',
      'Changes in connectors',
      'file issue write comment ask permission',
    ],
    ['agents', 'Ask me before', 'edits', 'File edits', 'approval policy permission'],
    ['agents', 'Ask me before', 'shell', 'Shell commands', 'approval policy permission terminal'],
    ['agents', 'Memory', 'memOn', 'Memory', 'remember'],
    ['agents', 'Memory', 'memLearn', 'Learn from conversations', 'dreaming propose'],
    ['agents', 'Memory', 'memAuto', 'Let Memory decide', 'autonomous'],
    ['agents', 'Artifacts', 'rich', 'Pages, not plain text', 'html briefs artifacts'],
    ['agents', 'Artifacts', 'replies', 'Pages can reply to their thread', 'page replies buttons'],
    ['computers', 'Other computers', 'hosts', 'Other computers', 'ssh iroh host remote link'],
    ['computers', 'Phones', 'phones', 'Allow phones to connect', 'iphone android pair'],
    ['look', 'Look', 'mode', 'Appearance', 'dark light theme system'],
    ['look', 'Look', 'text', 'Text size', 'font chat size'],
    ['look', 'Look', 'code', 'Code size', 'font editor mono'],
    ['look', 'Keyboard', 'keys', 'Shortcuts', 'keyboard keys bindings'],
    ['privacy', 'Where your data goes', 'telemetry', 'River Pilot itself', 'telemetry analytics'],
    ['privacy', 'Updates', 'updates', 'Check for updates automatically', 'update version'],
    ['privacy', 'Delete', 'delete', 'Delete all local history', 'erase remove history'],
  ];
