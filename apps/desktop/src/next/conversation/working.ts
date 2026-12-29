import { toolHeading } from '../../Trace';
import type { Item } from '../../types';
import { kindOfTool, type WorkKind } from '../ui/workPatterns';

/**
 * What a thread is working on, in a few plain words, for the one line a conversation shows
 * while it works: its own heading for the thought it is having ("Planning the retry window"),
 * what its command is for ("Running the core tests"), or what it reads, edits or searches.
 * The newest step that says something wins; a command with no description and a thought with
 * no heading say less than the step before them, so they only speak when nothing else has.
 */
export function nowWords(items: readonly Item[], titles: Record<string, string>): string {
  let vague = '';
  for (let index = items.length - 1; index >= 0; index--) {
    const words = stepWords(items[index], titles);
    if (!words) continue;
    if (!words.vague) return words.text;
    vague ||= words.text;
  }
  return vague || 'Working';
}

/** What a finished run of work last did, in the same words; nothing when no step says. */
export function lastWords(items: readonly Item[], titles: Record<string, string>): string {
  for (let index = items.length - 1; index >= 0; index--) {
    const words = stepWords(items[index], titles);
    if (words && !words.vague) return words.text;
  }
  return '';
}

/** The kind of work under way, from the newest step that says what it is, for the dot display. */
export function nowKind(items: readonly Item[]): WorkKind {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === 'reasoning') return 'think';
    if (item.kind !== 'tool' || !item.tool || OWN_BOOKKEEPING.has(item.tool.name)) continue;
    return kindOfTool(item.tool.name);
  }
  return 'think';
}

/** Steps an agent takes for itself, which say nothing about the work. */
const OWN_BOOKKEEPING = new Set([
  'scratchpad',
  'read_activity',
  'ui',
  'worktrees',
  'warp_threads',
  'skill_use',
  'connectors',
  'read_thread',
  'read_brief',
  'sleep_thread',
  'wake_thread',
]);

function stepWords(
  item: Item,
  titles: Record<string, string>,
): { text: string; vague?: boolean } | undefined {
  const running = item.state === 'running' || item.state === 'pending';
  if (item.kind === 'reasoning') {
    const heading = thoughtHeading(item.text);
    if (heading) return { text: heading };
    return running ? { text: 'Thinking', vague: true } : undefined;
  }
  if (item.kind !== 'tool' || !item.tool) return undefined;
  const name = item.tool.name;
  if (OWN_BOOKKEEPING.has(name)) return undefined;
  if (name === 'bash' || name === 'shell') {
    const description = argument(item, 'description');
    return description ? { text: gerund(description) } : { text: 'Running a command', vague: true };
  }
  // Said as if it were happening now, whether or not this step has finished: it is the latest.
  const { verb, object } = toolHeading({ ...item, state: 'running' }, titles);
  if (!verb && !object) return undefined;
  const text = [gerund(verb), object.replace(/ L\d+–\d+$/, '')].filter(Boolean).join(' ');
  return { text };
}

/** The heading a model gives its thought, "**Planning the fix**", the last if it gave several. */
export function thoughtHeading(text: string): string {
  let heading = '';
  for (const match of text.matchAll(/(?:^|\n)[ \t]*\*\*([^*\n]{2,90})\*\*[ \t]*(?=\n|$)/g))
    heading = match[1].trim();
  return heading.replace(/[.:]$/, '');
}

function argument(item: Item, key: string): string {
  let value = item.tool?.arguments;
  if (typeof value === 'string')
    try {
      value = JSON.parse(value);
    } catch {
      return '';
    }
  const found =
    value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return typeof found === 'string' ? found.trim().replace(/\s+/g, ' ') : '';
}

// Verbs of more than one syllable stressed on the last, whose last consonant doubles.
const STRESSED_LAST = new Set([
  'admit',
  'begin',
  'commit',
  'control',
  'emit',
  'forget',
  'omit',
  'permit',
  'prefer',
  'refer',
  'rerun',
  'reset',
  'submit',
  'transfer',
  'upset',
]);
// "Smoke test the CLI" is testing, not smoking.
const COMPOUND_FIRST = new Set([
  'smoke',
  'spot',
  'sanity',
  'type',
  'dry',
  'unit',
  'load',
  'stress',
]);
const COMPOUND_SECOND = new Set(['test', 'check', 'run']);
// "Cargo test" is running cargo, not cargoing.
const PROGRAMS = new Set([
  'bun',
  'cargo',
  'curl',
  'deno',
  'docker',
  'gh',
  'git',
  'jest',
  'kubectl',
  'node',
  'npm',
  'npx',
  'pip',
  'pnpm',
  'pytest',
  'python',
  'python3',
  'rustc',
  'tsc',
  'uv',
  'vitest',
  'yarn',
]);

/**
 * An instruction said as what is happening: "Run the core tests" is "Running the core tests",
 * "Lists files" is "Listing files". Words already in -ing stay as they are.
 */
export function gerund(phrase: string): string {
  const words = phrase.trim().split(/\s+/);
  if (!words[0]) return '';
  if (PROGRAMS.has(words[0].toLowerCase()))
    return `Running ${words[0].toLowerCase()} ${words.slice(1).join(' ')}`.trim();
  const at =
    words.length > 1 &&
    COMPOUND_FIRST.has(words[0].toLowerCase()) &&
    COMPOUND_SECOND.has(words[1].toLowerCase())
      ? 1
      : 0;
  words[at] = ingOf(words[at]);
  return words.join(' ');
}

function ingOf(word: string): string {
  const lower = word.toLowerCase();
  // Not a word to bend: a name in capitals, a program, or already happening.
  if (!/^[a-z]+$/.test(lower) || !/[aeiouy]/.test(lower) || lower.endsWith('ing')) return word;
  if (lower.length < 2 || (word.length > 1 && word === word.toUpperCase())) return word;
  let stem = lower;
  // "Lists", "Fixes", "Updates": the instruction's verb, then its -ing.
  if (/(?:[^aeiousy]|e)s$/.test(stem) && stem.length > 3) stem = stem.slice(0, -1);
  if (/(?:ss|sh|ch|x|z)e$/.test(stem) && lower.endsWith('es')) stem = stem.slice(0, -1);
  let ing: string;
  if (stem.endsWith('ie')) ing = `${stem.slice(0, -2)}ying`;
  else if (/(?:ee|ye|oe)$/.test(stem) || stem === 'be') ing = `${stem}ing`;
  else if (stem.endsWith('e')) ing = `${stem.slice(0, -1)}ing`;
  else if (doubles(stem)) ing = `${stem}${stem.at(-1)}ing`;
  else ing = `${stem}ing`;
  return word[0] === word[0].toUpperCase() ? ing[0].toUpperCase() + ing.slice(1) : ing;
}

function doubles(stem: string): boolean {
  if (!/[^aeiou][aeiou][^aeiouwxy]$/.test(stem)) return false;
  if (STRESSED_LAST.has(stem)) return true;
  return (stem.match(/[aeiouy]+/g) ?? []).length === 1;
}
