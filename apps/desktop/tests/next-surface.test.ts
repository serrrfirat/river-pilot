import { describe, expect, it } from 'vitest';
import { chosenSurface, SURFACE_KEY, surfaceUrl } from '../src/next/surface';
import { ago, dayLabel } from '../src/next/ui/time';

const storage = (saved: string | null) => ({
  getItem: (key: string) => (key === SURFACE_KEY ? saved : null),
});

describe('choosing the app’s face', () => {
  it('opens the classic app until this machine chooses the new one', () => {
    expect(chosenSurface(storage(null))).toBe('classic');
    expect(chosenSurface(storage('next'))).toBe('next');
    expect(chosenSurface(storage('classic'))).toBe('classic');
    expect(chosenSurface(storage('something else'))).toBe('classic');
  });

  it('finds the other page beside the one open now', () => {
    expect(surfaceUrl('next', 'tauri://localhost/index.html')).toBe('tauri://localhost/next.html');
    expect(surfaceUrl('classic', 'http://127.0.0.1:1420/next.html?x=1')).toBe(
      'http://127.0.0.1:1420/index.html',
    );
    expect(surfaceUrl('next', 'tauri://localhost/')).toBe('tauri://localhost/next.html');
  });
});

describe('times in the new app', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  it('says how long ago in a few words', () => {
    expect(ago('2026-12-19T11:59:40Z', now)).toBe('just now');
    expect(ago('2026-12-19T11:56:00Z', now)).toBe('4m ago');
    expect(ago('2026-12-19T09:00:00Z', now)).toBe('3h ago');
    expect(ago('2026-12-18T10:00:00Z', now)).toBe('yesterday');
    expect(ago('2026-12-14T12:00:00Z', now)).toBe('5 days ago');
    expect(ago('not a time', now)).toBe('');
  });

  it('names the day a message was sent on', () => {
    const today = new Date(2026, 11, 19, 15, 0);
    expect(dayLabel(new Date(2026, 11, 19, 8, 0).toISOString(), today)).toBe('Today');
    expect(dayLabel(new Date(2026, 11, 18, 23, 0).toISOString(), today)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 11, 16, 9, 0).toISOString(), today)).toBe(
      new Date(2026, 11, 16).toLocaleDateString(undefined, { weekday: 'long' }),
    );
    expect(dayLabel('', today)).toBe('');
  });
});
