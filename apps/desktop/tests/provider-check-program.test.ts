import { describe, expect, it } from 'vitest';

import { problemLabel, problemOf, problemText } from '../src/providerCheck';

// What `crates/core/src/claude_code.rs` answers when Claude Code is missing.
const missing =
  'Claude Code (claude) is not installed on this computer. Install it from https://code.claude.com, then run `claude` and type /login to sign in.';

describe('a provider that runs a program', () => {
  it('reads a missing Claude Code as not installed, not as a server out of reach', () => {
    expect(problemOf(missing)).toBe('program');
    expect(problemOf('Claude Code (claude) did not start: timed out')).toBe('program');
    expect(problemLabel(missing, true)).toBe('Not installed');
    expect(problemText(missing, { name: 'Claude Code', baseUrl: 'claude', local: true })).toBe(
      'Claude Code isn’t installed on this computer, or didn’t start. Install it, then try again.',
    );
  });
});
