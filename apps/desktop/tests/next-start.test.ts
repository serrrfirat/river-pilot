import { describe, expect, it, vi } from 'vitest';
import { repositoryToClone, startFolders } from '../src/next/pages/StartPage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const projects = [
  { name: 'tidewatch', cwd: '/home/me/Code/tidewatch' },
  { name: 'tidewatch', cwd: '/home/me/Code/tidewatch' },
  { name: 'harbor', cwd: '/home/me/Code/harbor' },
  { name: 'loose', cwd: '' },
];

describe('Start a project', () => {
  it('lists each folder once and finds one by name or path', () => {
    expect(startFolders(projects, '')).toEqual([
      { name: 'tidewatch', path: '/home/me/Code/tidewatch' },
      { name: 'harbor', path: '/home/me/Code/harbor' },
    ]);
    expect(startFolders(projects, 'HARB').map((folder) => folder.name)).toEqual(['harbor']);
    expect(startFolders(projects, 'Code/tide').map((folder) => folder.name)).toEqual(['tidewatch']);
  });

  it('offers a clone for a URL, an SSH address or host/owner/name', () => {
    expect(repositoryToClone('https://github.com/example/tidewatch.git', true)).toBe('tidewatch');
    expect(repositoryToClone('git@github.com:example/tidewatch.git', true)).toBe('tidewatch');
    expect(repositoryToClone('github.com/example/tidewatch', true)).toBe('tidewatch');
  });

  it('reads owner/name as a repository only when no folder matches it', () => {
    expect(repositoryToClone('example/tidewatch', false)).toBe('tidewatch');
    expect(repositoryToClone('Code/tide', true)).toBeUndefined();
  });

  it('leaves plain words and paths to the folder search', () => {
    expect(repositoryToClone('tidewatch', false)).toBeUndefined();
    expect(repositoryToClone('~/Code/tidewatch', false)).toBeUndefined();
    expect(repositoryToClone('', false)).toBeUndefined();
  });
});
