import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const SCRIPT = /\.(tsx|ts|jsx|js|mjs|cjs|mts)$/;

/**
 * The modules and folders in `dir` and below whose import paths differ only
 * by letter case. macOS resolves `./ArtifactComments` to `artifactComments.ts`
 * when both exist, as its disk ignores case, so the window imports the wrong
 * module there and nowhere else.
 */
function clashes(dir: string): string[][] {
  const found: string[][] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).filter(
    (entry) => entry.name !== 'node_modules' && !entry.name.startsWith('.'),
  );
  const byName = new Map<string, Set<string>>();
  for (const entry of entries) {
    const stem = entry.isDirectory() ? entry.name : entry.name.replace(SCRIPT, '');
    if (!entry.isDirectory() && stem === entry.name) continue;
    const key = stem.toLowerCase();
    byName.set(key, (byName.get(key) ?? new Set()).add(stem));
  }
  for (const names of byName.values())
    if (names.size > 1) found.push([...names].map((name) => join(dir, name)));
  for (const entry of entries)
    if (entry.isDirectory()) found.push(...clashes(join(dir, entry.name)));
  return found;
}

it('names no two modules alike but for letter case, so macOS imports the right one', () => {
  const root = join(__dirname, '..');
  expect([...clashes(join(root, 'src')), ...clashes(join(root, 'tests'))]).toEqual([]);
});
