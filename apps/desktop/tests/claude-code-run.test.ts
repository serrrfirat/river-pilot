import { describe, expect, it } from 'vitest';

import { claudeCodeOf } from '../src/claudeCode';
import type { ProviderConfig } from '../src/types';

const providers = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    preset: 'claude-code',
    api: 'claude-code',
    baseUrl: ' claude ',
    credential: 'none',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    credential: 'env',
  },
] as unknown as ProviderConfig[];

describe('the Claude Code a thread runs on', () => {
  it('is the program its provider names, with the model id', () => {
    expect(claudeCodeOf({ providers }, { model: 'claude-code/opus' })).toEqual({
      program: 'claude',
      model: 'opus',
    });
  });

  it('is none for a thread on another provider, or with no model', () => {
    expect(claudeCodeOf({ providers }, { model: 'anthropic/claude-opus-5-5' })).toBeNull();
    expect(claudeCodeOf({ providers }, { model: 'missing/opus' })).toBeNull();
    expect(claudeCodeOf({ providers }, { model: 'opus' })).toBeNull();
    expect(claudeCodeOf({ providers }, undefined)).toBeNull();
    expect(claudeCodeOf(undefined, { model: 'claude-code/opus' })).toBeNull();
  });
});
