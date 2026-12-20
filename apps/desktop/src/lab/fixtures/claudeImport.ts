import { emit } from '@tauri-apps/api/event';
import { CLAUDE_IMPORT_EVENT, type ClaudeArtifact, type ImportOutcome } from '../../claudeImport';

/** The lab's claude.ai account: a few pages of the kind people keep there. */
const LISTED: ClaudeArtifact[] = [
  ['Q1 roadmap one-pager', '2 hours ago'],
  ['Station readings dashboard', 'yesterday'],
  ['Onboarding flow, three options', '3 days ago'],
  ['Pricing page copy, round 2', '9 Dec'],
  ['Incident review: checkout timeouts', '2 Dec'],
  ['Team offsite agenda', '18 Nov'],
].map(([title, updated], n) => ({
  url: `https://claude.ai/artifacts/lab-${n + 1}`,
  title,
  updated,
  imported: null,
}));

/**
 * Importing from claude.ai on the lab's host, as `claude_artifacts_*` answers it: the listing
 * takes a moment, as Claude Code's does, and an import says how it goes, one page every
 * 0.7 seconds. A title with "offsite" in it doesn't come over, to show why.
 */
export function claudeImportLab() {
  let brought = new Map<string, string>();
  return {
    claude_artifacts_list: () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              artifacts: LISTED.map((artifact) => ({
                ...artifact,
                imported: brought.get(artifact.url) ?? null,
              })),
            }),
          1400,
        ),
      ),
    claude_artifacts_import: ({
      artifacts = [],
    }: {
      threadId?: string;
      artifacts?: { url: string; title: string }[];
    } = {}) => {
      const total = artifacts.length;
      const results: ImportOutcome[] = [];
      artifacts.forEach((artifact, done) => {
        setTimeout(() => {
          void emit(CLAUDE_IMPORT_EVENT, { done, total, title: artifact.title });
          const id = brought.get(artifact.url);
          results.push(
            /offsite/i.test(artifact.title)
              ? {
                  ...artifact,
                  state: 'failed',
                  reason:
                    'Claude Code didn’t hand over the whole page. Open it on claude.ai to check it’s yours.',
                }
              : {
                  ...artifact,
                  id: id ?? `lab-imported-${done}`,
                  state: id ? 'unchanged' : 'imported',
                  linked: !id,
                },
          );
        }, done * 700);
      });
      setTimeout(
        () => {
          brought = new Map([
            ...brought,
            ...results
              .filter((result) => result.id)
              .map((result) => [result.url, result.id!] as const),
          ]);
          void emit(CLAUDE_IMPORT_EVENT, { done: total, total, finished: true, results });
        },
        total * 700 + 300,
      );
      return { started: true, total };
    },
  };
}
