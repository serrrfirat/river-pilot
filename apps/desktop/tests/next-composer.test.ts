// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { saveAttachment } from '../src/attachments';
import { composerDraft, updateComposerDraft } from '../src/composerDrafts';
import {
  attachFiles,
  detach,
  promptOf,
  uploadsNow,
  uploadsSettled,
} from '../src/next/conversation/attach';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/attachments', () => ({ saveAttachment: vi.fn() }));

const hash = (n: number) => String(n).padStart(64, '0');

/** Saves each file under a content hash, as the host does, once `release` lets it land. */
function host() {
  const waiting: (() => void)[] = [];
  let saved = 0;
  vi.mocked(saveAttachment).mockImplementation(async (file: File) => {
    await new Promise<void>((resolve) => waiting.push(resolve));
    const id = ++saved;
    const picture = file.type.startsWith('image/');
    return {
      path: `/data/attachments/${hash(id)}${picture ? '.png' : '.txt'}`,
      name: file.name,
      mediaType: picture ? 'image/png' : 'text/plain',
    };
  });
  return {
    release: () => waiting.splice(0).forEach((resolve) => resolve()),
  };
}

let thread: { id: string; host?: string; draft: string };

beforeEach(() => {
  vi.mocked(invoke).mockResolvedValue(true);
  thread = { id: crypto.randomUUID(), draft: '' };
});

describe('files in the new message box', () => {
  it('shows a file the moment it lands in the box, and links it once the host has it', async () => {
    const { release } = host();
    composerDraft(thread);
    updateComposerDraft(thread.id, (current) => ({ ...current, text: 'Read this' }));
    attachFiles(thread, [new File(['notes'], 'notes.txt', { type: 'text/plain' })], () => {});
    expect(uploadsNow().filter((upload) => upload.threadId === thread.id)).toHaveLength(1);
    release();
    await uploadsSettled(thread.id);
    expect(uploadsNow().filter((upload) => upload.threadId === thread.id)).toHaveLength(0);
    const draft = composerDraft(thread);
    expect(draft.attachments.map((each) => each.name)).toEqual(['notes.txt']);
    expect(draft.text).toBe(`Read this [notes.txt](</data/attachments/${hash(1)}.txt>) `);
  });

  it('names pictures Image 1, Image 2 and links them by those names as the message goes', async () => {
    const { release } = host();
    const png = () => new File([new Uint8Array([137, 80])], 'shot.png', { type: 'image/png' });
    attachFiles(thread, [png(), png()], () => {});
    release();
    await uploadsSettled(thread.id);
    const draft = composerDraft(thread);
    expect(draft.attachments.map((each) => each.name)).toEqual(['Image 1', 'Image 2']);
    expect(draft.text).toBe('');
    expect(promptOf('Compare these', draft.attachments)).toBe(
      `Compare these\n\n[Image 1](</data/attachments/${hash(1)}.png>) [Image 2](</data/attachments/${hash(2)}.png>)`,
    );
  });

  it('takes a file out with its link', async () => {
    const { release } = host();
    attachFiles(thread, [new File(['a'], 'a.txt', { type: 'text/plain' })], () => {});
    release();
    await uploadsSettled(thread.id);
    const [file] = composerDraft(thread).attachments;
    detach(thread.id, file);
    expect(composerDraft(thread)).toMatchObject({ attachments: [] });
    expect(composerDraft(thread).text.trim()).toBe('');
  });

  it('reports a file the host could not take and leaves it out', async () => {
    vi.mocked(saveAttachment).mockRejectedValueOnce(new Error('disk full'));
    const failures: unknown[] = [];
    attachFiles(thread, [new File(['a'], 'a.txt')], (error) => failures.push(error));
    await uploadsSettled(thread.id);
    expect(String(failures[0])).toContain('Attaching a.txt failed');
    expect(composerDraft(thread).attachments).toEqual([]);
  });
});
