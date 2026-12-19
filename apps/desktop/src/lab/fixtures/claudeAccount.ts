import { emit } from '@tauri-apps/api/event';
import { CLAUDE_ACCOUNT_EVENT, type ClaudeAccountStatus } from '../../ClaudeAccount';
import type { Config } from '../../types';

/** The page the lab's sign-in "opens": nothing answers there. */
const PAGE = 'https://claude.ai/oauth/authorize?lab';

/**
 * Claude Code's sign-in on the lab's host, as `claude_account_*` answers it: a sign-in opens the
 * page after a moment (after an install of a few seconds, when `installed` is false), then waits
 * for a code. Any code but `wrong` signs in as sam@example.com on Max and turns publishing on in
 * `config`; `wrong` fails as Claude Code does. Each change is announced as the host would.
 */
export function claudeAccountLab(config: Config, start: Partial<ClaudeAccountStatus> = {}) {
  let status: ClaudeAccountStatus = {
    installed: true,
    signedIn: false,
    email: null,
    plan: null,
    pending: false,
    installing: false,
    url: null,
    error: null,
    ...start,
  };
  let publish = config.claudeArtifacts?.publish ?? false;
  const changed = (next: Partial<ClaudeAccountStatus>) => {
    status = { ...status, ...next };
    void emit(CLAUDE_ACCOUNT_EVENT, null);
  };
  const publishing = (on: boolean) => {
    publish = on;
    void emit('river-pilot-config', { ...config, claudeArtifacts: { publish } });
  };
  return {
    claude_account_status: () => status,
    claude_account_begin: () => {
      if (status.signedIn) {
        publishing(true);
        return status;
      }
      const install = !status.installed;
      changed({ pending: true, installing: install, error: null });
      setTimeout(
        () => {
          if (status.pending) changed({ installed: true, installing: false, url: PAGE });
        },
        install ? 3000 : 600,
      );
      return status;
    },
    claude_account_code: ({ code }: { code?: string } = {}) =>
      new Promise((resolve) =>
        setTimeout(() => {
          if (code === 'wrong')
            changed({
              pending: false,
              url: null,
              error: 'The sign-in didn’t finish: OAuth error: Invalid code',
            });
          else {
            changed({
              pending: false,
              url: null,
              signedIn: true,
              email: 'sam@example.com',
              plan: 'Max',
            });
            publishing(true);
          }
          resolve({});
        }, 700),
      ),
    claude_account_cancel: () => {
      changed({ pending: false, installing: false, url: null });
      return {};
    },
    claude_account_sign_out: () => {
      changed({ signedIn: false, email: null, plan: null });
      publishing(false);
      return {};
    },
  };
}
