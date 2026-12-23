/**
 * Whether a push should deploy a project, by the files it changed.
 *
 * Patterns are read in order and the last one that matches a file decides: `!docs/**` takes files out
 * again. `*` stays inside one folder, `**` crosses folders, `?` is one character. With only `!`
 * patterns, every other file counts.
 */
function toRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        source += '(?:[^/]+/)*';
      } else {
        source += '.*';
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export function matchesWatchPaths(patterns: readonly string[], files: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  const rules = patterns.map((raw) => {
    const exclude = raw.startsWith('!');
    let glob = (exclude ? raw.slice(1) : raw).replace(/^\.?\//, '');
    if (glob.endsWith('/')) glob += '**';
    return { exclude, regexp: toRegExp(glob) };
  });
  const start = rules.every((rule) => rule.exclude);
  return files.some((file) => rules.reduce((wanted, rule) => (rule.regexp.test(file) ? !rule.exclude : wanted), start));
}

/** Every file a push touched, or `null` when the payload doesn't say (then the push deploys). */
export function pushedFiles(payload: unknown): string[] | null {
  const { commits, forced, total_commits_count: total } = (payload ?? {}) as Record<string, unknown>;
  // GitHub lists at most 2048 commits, and a forced push lists only what it added.
  if (forced === true || !Array.isArray(commits) || commits.length === 0 || commits.length >= 2048) return null;
  // GitLab lists the last 20 only, and says how many there were.
  if (typeof total === 'number' && total > commits.length) return null;
  const files = new Set<string>();
  for (const commit of commits as Record<string, unknown>[]) {
    for (const key of ['added', 'modified', 'removed']) {
      const list = commit?.[key];
      if (!Array.isArray(list)) return null;
      for (const file of list) if (typeof file === 'string') files.add(file);
    }
  }
  return files.size === 0 ? null : [...files];
}

/** `[skip deploy]` anywhere in the last commit's message. */
export function skipsDeploy(message: string | null | undefined): boolean {
  return /\[(?:skip deploy|deploy skip|no deploy)\]/i.test(message ?? '');
}
