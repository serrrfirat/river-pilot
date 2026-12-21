import { describe, expect, it } from 'vitest';
import {
  chiefOf,
  crewOf,
  leadOf,
  looseOf,
  projectOfThread,
  projectsOf,
  projectThreads,
  workspaceOf,
} from '../src/next/data/model';
import type { Thread, Warp } from '../src/types';

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Projects/app',
    model: '',
    effort: '',
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    position: 0,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    unread: false,
    untitled: false,
    queuePaused: false,
    warp: null,
    ...patch,
  };
}

function warp(id: string, name: string, color = 3): Warp {
  return { id, name, color } as Warp;
}

const state = (threads: Thread[], warps: Warp[] = [], repoUrls: Record<string, string> = {}) => ({
  threads,
  warps,
  repoUrls,
});

describe('the new app’s projects', () => {
  it('finds the Chief of Staff, preferring the open one that persists', () => {
    const threads = [
      thread('old', { delegate: true, placement: 'retired' }),
      thread('backlog', { delegate: true, placement: 'backlog' }),
      thread('chief', { delegate: true, persistent: { tickSecs: 60 } }),
      thread('worker'),
    ];
    expect(chiefOf(threads)?.id).toBe('chief');
    expect(chiefOf([thread('worker')])).toBeUndefined();
  });

  it('lists warps in their order, then folders by name, without the Chief or closed threads', () => {
    const chief = thread('chief', {
      delegate: true,
      persistent: { tickSecs: 60 },
      cwd: '/home/dev',
    });
    const projects = projectsOf(
      state(
        [
          chief,
          thread('a', { warp: 'w2' }),
          thread('b', { warp: 'w1' }),
          thread('c', { cwd: '/home/dev/Projects/zeta' }),
          thread('d', { cwd: '/home/dev/Projects/alpha' }),
          thread('gone', { cwd: '/home/dev/Projects/alpha', placement: 'retired' }),
        ],
        [warp('w1', 'First'), warp('w2', 'Second'), warp('staff', 'Staff')],
      ),
      chief,
    );
    expect(projects.map((project) => project.name)).toEqual(['First', 'Second', 'alpha', 'zeta']);
    expect(projects.flatMap(projectThreads).map((each) => each.id)).not.toContain('gone');
    expect(projects.flatMap(projectThreads).map((each) => each.id)).not.toContain('chief');
  });

  it('keeps the Chief’s folder out of the projects: what the Chief started sits under it, the rest on its own', () => {
    const chief = thread('chief', {
      delegate: true,
      cwd: '/home/dev/Documents/Chief of Staff',
    });
    const threads = [
      chief,
      thread('welcome', { cwd: '/home/dev/Documents/Chief of Staff/' }),
      thread('memory', {
        title: 'Memory',
        cwd: '/home/dev/.river-pilot/memory-agent',
        memoryAgent: true,
      }),
      thread('asked', { cwd: '/home/dev/Documents/Chief of Staff', parent: 'welcome' }),
      thread('weekly', { cwd: '/home/dev/Documents/Chief of Staff', parent: 'chief' }),
      thread('reporting', { cwd: '/home/dev/Documents/Chief of Staff', reportsTo: 'chief' }),
      thread('work', { cwd: '/home/dev/Projects/app' }),
      // A warp the Chief's folder lends a thread is still that warp's.
      thread('warped', { cwd: '/home/dev/Documents/Chief of Staff', warp: 'w1' }),
    ];
    const sources = state(threads, [warp('w1', 'Launch')]);
    expect(projectsOf(sources, chief).map((project) => project.name)).toEqual(['Launch', 'app']);
    const crew = crewOf(sources, chief);
    expect(crew.map((branch) => branch.thread.id)).toEqual(['memory', 'weekly', 'reporting']);
    const loose = looseOf(sources, chief);
    expect(loose.map((branch) => branch.thread.id)).toEqual(['welcome']);
    expect(loose[0].children.map((branch) => branch.thread.id)).toEqual(['asked']);
    // Before there is a Chief, its folder is still in no project, and only the memory agent is
    // its own.
    expect(projectsOf(sources, undefined).map((project) => project.name)).toEqual([
      'Launch',
      'app',
    ]);
    expect(crewOf(sources, undefined).map((branch) => branch.thread.id)).toEqual(['memory']);
    expect(looseOf(sources, undefined).map((branch) => branch.thread.id)).toEqual([
      'chief',
      'welcome',
      'reporting',
    ]);
  });

  it('stands the projects folder’s own threads on their own, as a new thread there is', () => {
    const home = '/home/dev/Projects/';
    const sources = state(
      [
        thread('quick', { cwd: '/home/dev/Projects' }),
        thread('also', { cwd: '/home/dev/Projects/' }),
        thread('app', { cwd: '/home/dev/Projects/app' }),
        // A repository there is a project, and so is a warp.
        thread('repo', { cwd: '/home/dev/Projects' }),
        thread('named', { cwd: '/home/dev/Projects', warp: 'w1' }),
      ],
      [warp('w1', 'Launch')],
      { repo: 'https://github.com/someone/tools.git' },
    );
    expect(looseOf(sources, undefined, home).map((branch) => branch.thread.id)).toEqual([
      'quick',
      'also',
    ]);
    expect(projectsOf(sources, undefined, home).map((project) => project.name)).toEqual([
      'Launch',
      'app',
      'tools',
    ]);
    expect(crewOf(sources, undefined, home)).toEqual([]);
    // Without a projects folder, a folder's threads are its project, as before.
    expect(looseOf(sources, undefined)).toEqual([]);
    expect(projectsOf(sources, undefined).map((project) => project.name)).toEqual([
      'Launch',
      'app',
      'Projects',
      'tools',
    ]);
  });

  it('leaves the threads beside the Chief in a project’s folder to that project', () => {
    const chief = thread('chief', { delegate: true, cwd: '/home/dev/Projects/app' });
    const sources = state([chief, thread('work', { cwd: '/home/dev/Projects/app' })]);
    expect(projectsOf(sources, chief).map((project) => project.name)).toEqual(['app']);
    expect(crewOf(sources, chief)).toEqual([]);
  });

  it('counts a worktree’s thread in its repository’s project, named after its remote', () => {
    const projects = projectsOf(
      state(
        [
          thread('main', { cwd: '/home/dev/Projects/app' }),
          thread('branch', { cwd: '/home/dev/Projects/app/.river-pilot/worktrees/fix-1' }),
        ],
        [],
        { main: 'https://github.com/someone/app.git' },
      ),
      undefined,
    );
    expect(projects).toHaveLength(1);
    expect(projects[0].name).toBe('app');
    expect(projects[0].cwd).toBe('/home/dev/Projects/app');
    expect(projectThreads(projects[0]).map((each) => each.id)).toEqual(['main', 'branch']);
    expect(workspaceOf('/home/dev/Projects/app/.river-pilot/worktrees/fix-1')).toBe(
      '/home/dev/Projects/app',
    );
    expect(workspaceOf('/home/dev/Projects/app')).toBe('/home/dev/Projects/app');
  });

  it('makes the open root running the most threads the lead, and counts its workers', () => {
    const [project] = projectsOf(
      state([
        thread('solo'),
        thread('captain', { position: 1 }),
        thread('w1', { parent: 'captain' }),
        thread('w2', { parent: 'captain' }),
        thread('w3', { parent: 'w2' }),
        thread('bigger-in-backlog', { placement: 'backlog' }),
        thread('p1', { parent: 'bigger-in-backlog', placement: 'backlog' }),
        thread('p2', { parent: 'bigger-in-backlog', placement: 'backlog' }),
        thread('p3', { parent: 'bigger-in-backlog', placement: 'backlog' }),
        thread('p4', { parent: 'bigger-in-backlog', placement: 'backlog' }),
      ]),
      undefined,
    );
    expect(leadOf(project)).toEqual({
      thread: expect.objectContaining({ id: 'captain' }),
      workers: 3,
    });
    expect(projectOfThread([project], 'w3')?.key).toBe(project.key);
    expect(projectOfThread([project], 'nowhere')).toBeUndefined();
  });

  it('has one worker lead a project with no captain, and no lead once nothing is open', () => {
    const [one] = projectsOf(state([thread('only')]), undefined);
    expect(leadOf(one)).toEqual({ thread: expect.objectContaining({ id: 'only' }), workers: 0 });
    const [waiting] = projectsOf(state([thread('idle', { placement: 'backlog' })]), undefined);
    expect(leadOf(waiting)).toBeUndefined();
  });
});
