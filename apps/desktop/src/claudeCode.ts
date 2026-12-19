import type { Config, Thread } from './types';

/** What a thread's Claude Code runs: the program its provider names, and the model id. */
export interface ClaudeCodeRun {
  program: string;
  model: string;
}

/**
 * The Claude Code a thread runs on, when its model is at a provider whose API is
 * `claude-code` (`crates/core/presets/claude-code.toml`); otherwise `null`.
 */
export function claudeCodeOf(
  config: Pick<Config, 'providers'> | undefined,
  thread: Pick<Thread, 'model'> | undefined,
): ClaudeCodeRun | null {
  const reference = thread?.model ?? '';
  const slash = reference.indexOf('/');
  if (slash <= 0) return null;
  const provider = config?.providers?.find((each) => each.id === reference.slice(0, slash));
  if (provider?.api !== 'claude-code') return null;
  return { program: provider.baseUrl.trim() || 'claude', model: reference.slice(slash + 1) };
}
