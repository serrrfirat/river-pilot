import type { ClaudeArtifact } from '../../claudeArtifacts';

/** The lab's claude.ai account: a few pages of the kind people keep there. */
const LISTED: ClaudeArtifact[] = [
  ['Q1 roadmap one-pager', '2 hours ago'],
  ['Station readings dashboard', 'yesterday'],
  ['Onboarding flow, three options', '3 days ago'],
  ['Pricing page copy, round 2', '2026-12-09T10:20:00Z'],
  ['Incident review: checkout timeouts', '2 Dec'],
  ['Team offsite agenda', '18 Nov'],
].map(([title, updated], n) => ({
  url: `https://claude.ai/artifacts/lab-${n + 1}`,
  title,
  updated,
}));

/**
 * The user's claude.ai artifacts on the lab's host, as `claude_artifacts_list` answers it: the
 * listing takes a moment, as Claude Code's does. The lab's whiteboard stands for a copy an
 * earlier import left in the library.
 */
export function claudeArtifactsLab() {
  return {
    claude_artifacts_list: () =>
      new Promise((resolve) => setTimeout(() => resolve({ artifacts: LISTED }), 1400)),
    claude_artifacts_copies: () => ({
      copies: [
        { id: 'lab-artifact-board', threadId: '', url: 'https://claude.ai/artifacts/lab-6' },
      ],
    }),
  };
}
