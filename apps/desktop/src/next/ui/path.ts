/** The user's home folder as `~`, so paths read as they do in a terminal. */
export function shortPath(path: string, home: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}
