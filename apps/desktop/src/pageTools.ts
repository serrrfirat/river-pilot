/**
 * The tools an artifact's page calls through the page bridge (`tools/call`
 * in the MCP Apps dialect, `pageRpc.ts`). Each is answered by the host that
 * owns the artifact, for that artifact only: the page names no artifact, and
 * River Pilot fills in its own.
 *
 * `read_data` and `write_data` keep the artifact's shared data: collections
 * of JSON records that the page reads and writes as the user uses it, and
 * that agents read and edit with tools of the same names
 * (`crates/core/src/artifact_data.rs`). `list_files`, `read_file` and
 * `write_file` keep the files the user picks in the page, which agents read
 * with `read_artifact_file` (`crates/core/src/artifact_files.rs`).
 *
 * `connectors` and `connector_read` read through the user's connectors
 * (Linear, GitHub, Notion, …) with the tools their servers mark read-only,
 * once the user allows the artifact (`crates/core/src/artifact_tools.rs`).
 */

import { workflow } from './api';

/** An MCP tool as `tools/list` describes it. */
export interface PageTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const COLLECTION = {
  type: 'string',
  description: 'The collection, such as "votes" or "rows": letters, digits, "-", "_" and ".".',
};

const FILE_NAME = {
  type: 'string',
  description: 'The file’s name, without "/" or "\\".',
};

/** The tools of an artifact's page. */
export const ARTIFACT_TOOLS: readonly PageTool[] = [
  {
    name: 'read_data',
    description:
      'Read this artifact’s shared data: every collection (omit collection, with each one’s record count), one collection, or one record (key with collection). Pass the answer’s next as after for more.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: COLLECTION,
        key: { type: 'string', description: 'One record’s key; needs collection.' },
        prefix: { type: 'string', description: 'Only records whose key starts with this.' },
        after: { type: 'string', description: 'The next of the previous read.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Default 100.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'write_data',
    description:
      'Write one record of this artifact’s shared data: add (omit key), replace (key), or delete (value null). Pass the revision you read to write only if no one changed the record since; 0 writes only a new record.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: COLLECTION,
        key: { type: 'string', description: 'The record’s key; omit to add under a new key.' },
        value: { description: 'Any JSON up to 64 KiB; null deletes the record.' },
        revision: { type: 'integer', minimum: 0 },
      },
      required: ['collection', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_files',
    description:
      'List the files this artifact keeps, such as ones the user picked in the page: name, mimeType, bytes and sha256 of each.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_file',
    description:
      'Read one file this artifact keeps: its name, mimeType and bytes as base64 in data.',
    inputSchema: {
      type: 'object',
      properties: { name: FILE_NAME },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description:
      'Keep a file with this artifact, such as one the user picked in an <input type="file">, or replace one: its bytes as base64 in data, at most 10 MiB (50 MiB and 200 files per artifact). data null deletes it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: FILE_NAME,
        mimeType: { type: 'string' },
        data: { type: ['string', 'null'], description: 'The bytes as base64; null deletes.' },
      },
      required: ['name', 'data'],
      additionalProperties: false,
    },
  },
];

/** The tools that read through the user's connectors, once the user allows the artifact. */
export const CONNECTOR_TOOLS: readonly PageTool[] = [
  {
    name: 'connectors',
    description:
      'List the work tools the user connected River Pilot to (such as Linear, GitHub, Notion or Jira). Without connector: each connector, its state and its tool names. With connector: its tools with their input schemas and whether each is readOnly; query narrows them by name or description.',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', description: 'A connector’s id or name.' },
        query: { type: 'string', description: 'Only tools whose name or description has this.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connector_read',
    description:
      'Run a connector tool its server marks read-only (readOnly in connectors), such as listing issues or reading a doc. It changes nothing. The result is the tool’s text, often JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', description: 'The connector’s id, from connectors.' },
        tool: { type: 'string', description: 'The tool’s name, from connectors.' },
        arguments: { type: 'object', description: 'The tool’s arguments, as its schema says.' },
      },
      required: ['connector', 'tool'],
      additionalProperties: false,
    },
  },
];

/**
 * Tools the window answers itself: reading aloud with the computer's voices
 * (`speech.ts`). Nothing is sent anywhere, so they need no consent, only the
 * user's presence: a page speaks while it has the keyboard.
 */
export const SPEECH_TOOLS: readonly PageTool[] = [
  {
    name: 'speak',
    description:
      'Read text aloud to the user with this computer’s voice, while they use the page; keep the text on screen too. Answers once it is spoken (result "completed") or stopped ("stopped"). A new one replaces the one speaking.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 2000, description: 'Plain text.' },
        language: {
          type: 'string',
          description: 'The text’s language as a BCP 47 tag, such as "en" or "pt-BR".',
        },
        rate: { type: 'number', minimum: 0.5, maximum: 2, description: '1 is normal.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_speaking',
    description: 'Stop what this page is reading aloud.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** Whether the window answers `name` itself. */
export const isSpeechTool = (name: string) => SPEECH_TOOLS.some((tool) => tool.name === name);

/** The longest text a page has read in one `speak`. */
export const MAX_SPOKEN = 2000;

/** A `speak` call's words, or why they cannot be read. */
export function spokenWords(
  args: Record<string, unknown>,
): { text: string; language?: string; rate?: number } | string {
  const { text, language, rate } = args;
  if (typeof text !== 'string' || !text.trim()) return 'Give the text to read';
  if (text.length > MAX_SPOKEN) return `Read at most ${MAX_SPOKEN} characters at a time`;
  if (
    language !== undefined &&
    (typeof language !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(language))
  ) {
    return 'The language is a BCP 47 tag, such as "en" or "pt-BR"';
  }
  if (rate !== undefined && (typeof rate !== 'number' || !(rate >= 0.5 && rate <= 2))) {
    return 'The rate is a number from 0.5 to 2';
  }
  return {
    text,
    ...(language === undefined ? {} : { language }),
    ...(rate === undefined ? {} : { rate }),
  };
}

/** Whether `name` reads through the user's connectors, which the user allows per artifact. */
export const isConnectorTool = (name: string) => CONNECTOR_TOOLS.some((tool) => tool.name === name);

const OPERATIONS: Record<string, string> = {
  connectors: 'artifact_tool',
  connector_read: 'artifact_tool',
  read_data: 'artifact_data',
  write_data: 'write_artifact_data',
  list_files: 'artifact_files',
  read_file: 'artifact_files',
  write_file: 'write_artifact_file',
};

/** Calls a page may have on their way at once; past that, the next is refused. */
export const MAX_PAGE_CALLS = 16;

/** An MCP `CallToolResult`. */
export type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ownKeys = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A `tools/call`'s tool and arguments, or why it names no tool River Pilot offers. */
export function toolCall(
  params: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } | string {
  const { name } = params;
  if (typeof name !== 'string' || !(Object.hasOwn(OPERATIONS, name) || isSpeechTool(name))) {
    return `Unknown tool: ${typeof name === 'string' ? name.slice(0, 64) : String(name)}`;
  }
  if (params.arguments !== undefined && !ownKeys(params.arguments)) {
    return 'The arguments must be an object';
  }
  return { name, arguments: (params.arguments as Record<string, unknown> | undefined) ?? {} };
}

export const toolResult = (structured: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(structured) }],
  structuredContent: structured,
});

export const toolError = (message: string): ToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

/**
 * Runs tool `name` for the page of artifact `artifactId`, on the host of its
 * thread `threadId`. A refusal or failure is the tool's result, as MCP has
 * it, so the page reads why.
 */
export async function callPageTool(
  threadId: string,
  artifactId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    // Listing is reading with no name: a page cannot list by naming one.
    const input = isConnectorTool(name)
      ? { tool: name, arguments: args }
      : name === 'list_files'
        ? {}
        : args;
    const result = await workflow<unknown>(threadId, OPERATIONS[name], {
      ...input,
      id: artifactId,
    });
    // A connector's tool answers in text, as MCP tools do.
    if (typeof result === 'string') return { content: [{ type: 'text', text: result }] };
    const structured = ownKeys(result) ? result : { result };
    return {
      content: [{ type: 'text', text: JSON.stringify(structured) }],
      structuredContent: structured,
    };
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}
