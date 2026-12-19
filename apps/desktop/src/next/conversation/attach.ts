import { saveAttachment } from '../../attachments';
import {
  attachmentMediaType,
  dropPreview,
  isPicture,
  keepPreview,
  readPreview,
} from '../../attachmentPreviews';
import {
  attachmentLink,
  canonicalLinks,
  sameContent,
  unlinkFile,
} from '../../attachmentReferences';
import { composerDraft, updateComposerDraft } from '../../composerDrafts';
import { nextImageName, withPictureLinks } from '../../pictureNames';
import type { Attachment, Thread } from '../../types';

/**
 * Files and pictures going with a message, as the new app's message box takes
 * them: each shows in its tray the moment it lands there, uploads to the
 * thread's host behind it, and Send waits for the ones still on their way.
 *
 * A picture is named `Image N` and links itself by that name as it is sent
 * (`withPictureLinks`); any other file is linked at the end of the text, as
 * the classic message box links a dropped file, so the agent reads the link
 * to find it.
 */

export interface Upload {
  id: string;
  threadId: string;
  name: string;
  picture: boolean;
}

let uploads: readonly Upload[] = [];
const landing = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function setUploads(next: readonly Upload[]) {
  uploads = next;
  listeners.forEach((listener) => listener());
}

export function subscribeUploads(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const uploadsNow = () => uploads;

/** Starts uploading `files` for `thread`'s next message. Each failure goes to `fail`. */
export function attachFiles(
  thread: Pick<Thread, 'id' | 'host' | 'draft'>,
  files: Iterable<File>,
  fail: (error: unknown) => void,
) {
  composerDraft(thread);
  for (const file of files) {
    const id = crypto.randomUUID();
    const mediaType = attachmentMediaType(file);
    const picture = isPicture(mediaType);
    const name = file.name || (picture ? 'pasted.png' : 'file');
    setUploads([...uploads, { id, threadId: thread.id, name, picture }]);
    const run = (async () => {
      try {
        const saved = await saveAttachment(file, thread);
        if (picture) keepPreview(saved.path, await readPreview(file, mediaType));
        updateComposerDraft(thread.id, (current) => {
          if (current.attachments.some((each) => sameContent(each.path, saved.path)))
            return current;
          if (picture)
            return {
              ...current,
              attachments: [
                ...current.attachments,
                { ...saved, name: nextImageName(current.attachments) },
              ],
            };
          const gap = !current.text || /\s$/.test(current.text) ? '' : ' ';
          return {
            text: `${current.text}${gap}${attachmentLink(saved.name, saved.path)} `,
            attachments: [...current.attachments, saved],
          };
        });
      } catch (error) {
        fail(new Error(`Attaching ${name} failed: ${String(error)}`, { cause: error }));
      } finally {
        landing.delete(id);
        setUploads(uploads.filter((upload) => upload.id !== id));
      }
    })();
    landing.set(id, run);
  }
}

/** Waits for `threadId`'s files still uploading; a failed one is simply left out. */
export async function uploadsSettled(threadId: string) {
  const waiting = uploads
    .filter((upload) => upload.threadId === threadId)
    .map((upload) => landing.get(upload.id));
  await Promise.all(waiting);
}

/** Takes `attachment` out of `threadId`'s next message, and its link with it. */
export function detach(threadId: string, attachment: Attachment) {
  updateComposerDraft(threadId, (current) => ({
    text: unlinkFile(current.text, attachment.path),
    attachments: current.attachments.filter((each) => !sameContent(each.path, attachment.path)),
  }));
  dropPreview(attachment.path);
}

/** The text a message goes with: its links naming the files it carries, its pictures linked. */
export function promptOf(text: string, attachments: Attachment[]): string {
  return withPictureLinks(canonicalLinks(text, attachments), attachments).trim();
}
