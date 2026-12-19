/**
 * An artifact's page asking the model of the thread that owns it, through
 * MCP's `sampling/createMessage`. The page sends text messages and gets the
 * model's text back; River Pilot sends no tools, files or chat with them.
 * The user allows or blocks each artifact once (`HtmlPreview`), and the
 * engine's `ask_artifact_model` holds each artifact to a rate.
 */
import { workflow } from './api';
import { isPlainObject } from './pageBridge';

/** Questions a page may have waiting for the user's answer at once. */
export const MAX_WAITING_QUESTIONS = 4;
/** Questions a page may have with the model at once. */
export const MAX_ASKING = 3;
/** The engine's limits (`artifact_model.rs`), checked here first. */
const MAX_MESSAGES = 50;
const MAX_TEXT = 64 * 1024;
const MAX_SYSTEM = 8 * 1024;

export interface PageQuestion {
  messages: { role: 'user' | 'assistant'; text: string }[];
  system?: string;
}

export interface ModelAnswer {
  text: string;
  model: string;
  truncated: boolean;
}

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** A message's text: one text block, or text blocks in a list; anything else is refused. */
function textOf(content: unknown): string | null {
  const blocks = Array.isArray(content) ? content : [content];
  if (!blocks.length) return null;
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string')
      return null;
    texts.push(block.text);
  }
  return texts.join('\n');
}

/** The question in `sampling/createMessage` params, or why it cannot be asked. */
export function questionFromRpc(params: unknown): PageQuestion | string {
  if (!isPlainObject(params) || !Array.isArray(params.messages))
    return 'sampling/createMessage needs messages';
  if (params.tools !== undefined || params.toolChoice !== undefined)
    return 'River Pilot asks the model for a page without tools';
  const { messages, systemPrompt } = params;
  if (!messages.length || messages.length > MAX_MESSAGES)
    return `A question has 1 to ${MAX_MESSAGES} messages`;
  const asked: PageQuestion['messages'] = [];
  for (const message of messages) {
    if (!isPlainObject(message) || (message.role !== 'user' && message.role !== 'assistant'))
      return 'A message’s role is user or assistant';
    const text = textOf(message.content);
    if (text === null) return 'River Pilot passes only text to the model';
    if (!text.trim()) return 'A message has text';
    asked.push({ role: message.role, text });
  }
  if (asked[asked.length - 1].role !== 'user') return 'A question ends with a user message';
  if (bytes(asked.map((message) => message.text).join('')) > MAX_TEXT)
    return `A question’s messages hold at most ${MAX_TEXT / 1024} KiB of text`;
  if (systemPrompt !== undefined && typeof systemPrompt !== 'string') return 'systemPrompt is text';
  if (systemPrompt && bytes(systemPrompt) > MAX_SYSTEM)
    return `A page’s system prompt is at most ${MAX_SYSTEM / 1024} KiB`;
  return systemPrompt?.trim() ? { messages: asked, system: systemPrompt } : { messages: asked };
}

/** Asks the model of thread `thread` the question its artifact `artifact`'s page wrote. */
export const askPageModel = (thread: string, artifact: string, question: PageQuestion) =>
  workflow<ModelAnswer>(thread, 'ask_artifact_model', { id: artifact, ...question });

/** The answer as MCP's `CreateMessageResult`. */
export const samplingResult = (answer: ModelAnswer) => ({
  role: 'assistant',
  content: { type: 'text', text: answer.text },
  model: answer.model,
  stopReason: answer.truncated ? 'maxTokens' : 'endTurn',
});
