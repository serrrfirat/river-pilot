/**
 * The tools an artifact's page calls through the page bridge (`tools/call`
 * in the MCP Apps dialect, `pageRpc.ts`). Each is answered by the host that
 * owns the artifact, for that artifact only: the page names no artifact, and
 * River Pilot fills in its own.
 *
 * `read_data` and `write_data` keep the artifact's shared data: collections
 * of JSON records that the page reads and writes as the user uses it, and
 * that agents read and edit with tools of the same names
 * (`crates/core/src/artifact_data.rs`).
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

export const DATA_TOOLS: readonly PageTool[] = [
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
];

const OPERATIONS: Record<string, string> = {
  read_data: 'artifact_data',
  write_data: 'write_artifact_data',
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
  if (typeof name !== 'string' || !Object.hasOwn(OPERATIONS, name)) {
    return `Unknown tool: ${typeof name === 'string' ? name.slice(0, 64) : String(name)}`;
  }
  if (params.arguments !== undefined && !ownKeys(params.arguments)) {
    return 'The arguments must be an object';
  }
  return { name, arguments: (params.arguments as Record<string, unknown> | undefined) ?? {} };
}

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
    const result = await workflow<unknown>(threadId, OPERATIONS[name], { ...args, id: artifactId });
    const structured = ownKeys(result) ? result : { result };
    return {
      content: [{ type: 'text', text: JSON.stringify(structured) }],
      structuredContent: structured,
    };
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}
