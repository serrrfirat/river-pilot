import type { Connector, ConnectorPreset, ConnectorsStatus, ConnectorTool } from '../../connectors';
import type { Item } from '../../types';

/**
 * Settings → Connectors in the lab: a host that keeps its connectors in
 * memory and answers as `crates/connectors` does, a browser sign-in taking a
 * few seconds. Presets and logos as `crates/connectors/src/catalog.rs` has
 * them (logos from Simple Icons, CC0).
 */
export const connectorPresets: ConnectorPreset[] = [
  {
    id: 'linear',
    name: 'Linear',
    blurb: 'Issues, projects and cycles',
    url: 'https://mcp.linear.app/mcp',
    auth: 'oauth',
    icon: 'M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z',
  },
  {
    id: 'github',
    name: 'GitHub',
    blurb: 'Issues, pull requests and code',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: 'token',
    icon: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
    tokenHelp:
      'A fine-grained personal access token with read access to the repositories agents should see.',
    tokenUrl: 'https://github.com/settings/personal-access-tokens/new',
  },
  {
    id: 'notion',
    name: 'Notion',
    blurb: 'Pages, docs and databases',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
    icon: 'M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z',
  },
  {
    id: 'basecamp',
    name: 'Basecamp',
    blurb: 'To-dos, messages and docs',
    url: 'https://mcp.basecamp.com/mcp',
    auth: 'oauth',
    icon: 'M12.6516 22.453c-4.0328 0-7.575-1.5542-10.244-4.4946a1.11 1.11 0 0 1-.219-1.1338c.7008-1.8884 2.5935-6.2808 5.0205-6.2948h.0125c1.219 0 2.1312.9655 2.8648 1.7412.2192.2324.555.5875.7818.7611.5656-.5587 1.6775-2.4158 2.5422-4.2779.259-.5567.9203-.7985 1.4765-.5402.557.2584.7988.919.5404 1.4762-2.6217 5.6503-4.019 5.6503-4.478 5.6503-1.022 0-1.7628-.7843-2.4791-1.5422-.3208-.339-.9878-1.045-1.2482-1.045h-.0004c-.5665.095-1.8085 2.0531-2.6966 4.2034 2.1925 2.1722 4.9232 3.2726 8.1266 3.2726 4.3955 0 7.683-1.1964 9.0996-3.2953-.4888-5.585-3.5642-13.1634-9.0996-13.1634-4.6855 0-8.2152 3.264-10.4915 9.7007-.205.579-.8416.8828-1.4187.6776-.5789-.2047-.882-.8398-.6776-1.4185 2.624-7.421 6.859-11.1833 12.5878-11.1833 7.4826 0 10.9304 9.5613 11.3458 15.588a1.1154 1.1154 0 0 1-.1456.6314c-1.7407 3.0221-5.7182 4.6864-11.2002 4.6864Z',
  },
  {
    id: 'atlassian',
    name: 'Jira and Confluence',
    blurb: 'Atlassian issues and pages',
    url: 'https://mcp.atlassian.com/v1/mcp',
    auth: 'oauth',
    icon: 'M7.12 11.084a.683.683 0 00-1.16.126L.075 22.974a.703.703 0 00.63 1.018h8.19a.678.678 0 00.63-.39c1.767-3.65.696-9.203-2.406-12.52zM11.434.386a15.515 15.515 0 00-.906 15.317l3.95 7.9a.703.703 0 00.628.388h8.19a.703.703 0 00.63-1.017L12.63.38a.664.664 0 00-1.196.006z',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    blurb: 'Errors and releases',
    url: 'https://mcp.sentry.dev/mcp',
    auth: 'oauth',
    icon: 'M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z',
  },
];

const tool = (
  name: string,
  description: string,
  readOnly: boolean,
  title?: string,
): ConnectorTool => ({
  name,
  description,
  readOnly,
  ...(title ? { title } : {}),
});

const linearTools: ConnectorTool[] = [
  tool('list_issues', 'List issues by team, assignee, status, label or cycle', true),
  tool('get_issue', 'Read one issue with its description and attachments', true),
  tool('list_comments', 'Read the comments on an issue', true),
  tool('list_projects', 'List projects and their status', true),
  tool('get_project', 'Read a project with its milestones', true),
  tool('list_cycles', 'List a team’s cycles', true),
  tool('list_teams', 'List the workspace’s teams', true),
  tool('list_users', 'List the workspace’s people', true),
  tool('list_documents', 'List documents', true),
  tool('get_document', 'Read a document', true),
  tool('search_documentation', 'Search Linear’s own documentation', true),
  tool('list_issue_labels', 'List a team’s labels', true),
  tool('list_issue_statuses', 'List a team’s workflow states', true),
  tool('get_user', 'Read a person', true),
  tool('list_milestones', 'List a project’s milestones', true),
  tool('get_team', 'Read a team', true),
  tool('save_issue', 'Create or update an issue', false),
  tool('save_comment', 'Comment on an issue', false),
  tool('save_project', 'Create or update a project', false),
  tool('save_document', 'Create or update a document', false),
];

const githubTools: ConnectorTool[] = [
  tool('search_issues', 'Search issues and pull requests', true, 'Search issues'),
  tool('get_pull_request', 'Read a pull request', true, 'Read a pull request'),
  tool('get_file_contents', 'Read a file in a repository', true, 'Read a file'),
  tool('list_commits', 'List a branch’s commits', true, 'List commits'),
  tool('create_issue', 'Open an issue', false, 'Open an issue'),
  tool('add_issue_comment', 'Comment on an issue or pull request', false, 'Comment'),
];

const notionTools: ConnectorTool[] = [
  tool('notion-search', 'Search pages and databases', true),
  tool('notion-fetch', 'Read a page or database', true),
  tool('notion-create-pages', 'Create pages', false),
  tool('notion-update-page', 'Change a page', false),
];

const toolsOf: Record<string, ConnectorTool[]> = {
  linear: linearTools,
  github: githubTools,
  notion: notionTools,
  basecamp: [
    tool('get_my_assignments', 'Your to-dos across projects', true),
    tool('search', 'Search messages, to-dos and docs', true),
    tool('create_todo', 'Add a to-do', false),
  ],
};

function preset(id: string) {
  return connectorPresets.find((entry) => entry.id === id)!;
}

function connector(id: string, fields: Partial<Connector>): Connector {
  const made = preset(id);
  return {
    id,
    name: made.name,
    preset: id,
    url: made.url,
    auth: made.auth,
    enabled: true,
    state: 'connected',
    error: null,
    tools: toolsOf[id] ?? [],
    signInUrl: null,
    hasClientId: false,
    ...fields,
  };
}

/** The backend methods, over connectors that start as `start` has them. */
export function connectorsBackend(start: 'empty' | 'working' = 'working'): Record<string, unknown> {
  let connectors: Connector[] =
    start === 'empty'
      ? []
      : [
          connector('linear', {}),
          connector('github', {}),
          connector('notion', { state: 'signed_out', tools: [] }),
        ];
  const status = (): ConnectorsStatus => ({ connectors, presets: connectorPresets });
  const set = (id: string, fields: Partial<Connector>) => {
    connectors = connectors.map((entry) => (entry.id === id ? { ...entry, ...fields } : entry));
  };
  const later = (ms: number, id: string, fields: () => Partial<Connector>) =>
    setTimeout(() => {
      if (connectors.some((entry) => entry.id === id)) set(id, fields());
    }, ms);
  const connected = (id: string) => () => ({
    state: 'connected' as const,
    signInUrl: null,
    tools:
      toolsOf[connectors.find((entry) => entry.id === id)?.preset ?? ''] ?? linearTools.slice(0, 5),
  });
  return {
    connectors: () => status(),
    connector_add: (asked: Record<string, unknown>) => {
      const made = asked.preset ? preset(String(asked.preset)) : null;
      const auth = (asked.auth as Connector['auth']) ?? made?.auth ?? 'oauth';
      const name = String(asked.name ?? made?.name ?? new URL(String(asked.url)).hostname);
      const id = made?.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      connectors = [
        ...connectors,
        {
          id,
          name,
          preset: made?.id ?? null,
          url: String(asked.url ?? made?.url),
          auth,
          enabled: true,
          state: auth === 'oauth' ? 'signed_out' : 'connecting',
          error: null,
          tools: [],
          signInUrl: null,
          hasClientId: Boolean(asked.clientId),
        },
      ];
      if (auth !== 'oauth') later(1200, id, connected(id));
      return status();
    },
    connector_sign_in: (asked: Record<string, unknown>) => {
      const id = String(asked.id);
      set(id, {
        state: 'signing_in',
        signInUrl: `https://example.com/authorize?client=${id}`,
        error: null,
      });
      later(3500, id, connected(id));
      return status();
    },
    connector_cancel: (asked: Record<string, unknown>) => {
      set(String(asked.id), { state: 'signed_out', signInUrl: null });
      return status();
    },
    connector_sign_out: (asked: Record<string, unknown>) => {
      set(String(asked.id), { state: 'signed_out', tools: [] });
      return status();
    },
    connector_reconnect: (asked: Record<string, unknown>) => {
      const id = String(asked.id);
      set(id, { state: 'connecting', error: null });
      later(900, id, connected(id));
      return status();
    },
    connector_update: (asked: Record<string, unknown>) => {
      const id = String(asked.id);
      if (typeof asked.enabled === 'boolean') {
        set(id, { enabled: asked.enabled, state: asked.enabled ? 'connecting' : 'off', tools: [] });
        if (asked.enabled) later(900, id, connected(id));
      }
      if (typeof asked.clientId === 'string') set(id, { hasClientId: asked.clientId !== '' });
      if (typeof asked.token === 'string') {
        set(id, { state: 'connecting' });
        later(900, id, connected(id));
      }
      return status();
    },
    connector_remove: (asked: Record<string, unknown>) => {
      connectors = connectors.filter((entry) => entry.id !== asked.id);
      return status();
    },
  };
}

/**
 * A turn in which a Claude Code thread reads an issue through its Linear
 * connector, then files a follow-up: the calls as Claude Code names them
 * (`mcp__river-pilot__…`), starting a minute after `after`.
 */
export function connectorTurn(threadId: string, after: string): Item[] {
  const start = Date.parse(after) + 60_000;
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const call = (
    id: string,
    seconds: number,
    name: string,
    args: Record<string, unknown>,
    output: string,
  ): Item => ({
    id,
    threadId,
    kind: 'tool',
    state: 'complete',
    text: '',
    at: at(seconds),
    doneAt: at(seconds + 1),
    tool: { name: `mcp__river-pilot__${name}`, arguments: args, output },
  });
  const ask = "What's still open on ENG-412? File a follow-up for anything this fix left out.";
  return [
    {
      id: 'connector-turn-ask',
      threadId,
      kind: 'user',
      state: 'complete',
      text: ask,
      message: { type: 'text', text: ask },
      at: at(0),
    },
    call(
      'connector-turn-list',
      4,
      'connectors',
      {},
      JSON.stringify(
        {
          connectors: [
            {
              connector: 'linear',
              name: 'Linear',
              state: 'connected',
              tools: ['get_issue', 'list_comments', 'save_issue'],
            },
            {
              connector: 'github',
              name: 'GitHub',
              state: 'connected',
              tools: ['get_pull_request', 'search_code'],
            },
          ],
        },
        null,
        2,
      ),
    ),
    call(
      'connector-turn-issue',
      7,
      'connector_read',
      { connector: 'linear', tool: 'get_issue', arguments: { id: 'ENG-412' } },
      'ENG-412 · Durations round sixty minutes into "1h 60m"\nState: In Review · Assignee: you\n\n- [x] Carry sixty minutes into the hour\n- [ ] Durations under a minute read "0h 0m"',
    ),
    call(
      'connector-turn-comments',
      10,
      'connector_read',
      { connector: 'linear', tool: 'list_comments', arguments: { issueId: 'ENG-412' } },
      'Mara: the sub-minute case shows up on short tides too, but it can wait for its own issue.',
    ),
    {
      id: 'connector-turn-plan',
      threadId,
      kind: 'assistant',
      state: 'complete',
      text: 'ENG-412 is done apart from durations under a minute, which still read "0h 0m". Mara asked for that in its own issue, so I\'m filing it.',
      at: at(14),
    },
    call(
      'connector-turn-file',
      18,
      'connector_call',
      {
        connector: 'linear',
        tool: 'save_issue',
        arguments: {
          team: 'ENG',
          title: 'Show durations under a minute in seconds',
          relatedTo: 'ENG-412',
        },
      },
      'Created ENG-431 · Show durations under a minute in seconds',
    ),
    {
      id: 'connector-turn-reply',
      threadId,
      kind: 'assistant',
      state: 'complete',
      text: 'Filed **ENG-431** for durations under a minute and linked it to ENG-412. Nothing else on ENG-412 is open.',
      at: at(22),
    },
  ];
}
