/** A project's settings file, read into variables and written as shell lines. */

/** Matches a `KEY=value` line; leading whitespace allowed, comments never match. */
const ENV_LINE_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/**
 * Simple line parser for the release's final `.env` content: splits `KEY=value` pairs (comments
 * and non-matching lines ignored) and strips a single layer of surrounding quotes, unescaping
 * `\"`/`\\` inside a double-quoted value (the inverse of `envfile.ts`'s `formatAssignment`).
 */
export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = ENV_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1] as string;
    let value = match[2] as string;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Wraps `value` in single quotes for a POSIX shell, escaping any single quote it contains as
 * `'\''` (close, escaped literal, reopen), so nothing in it is read as shell.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `command` with `env` set before it. */
export function withEnv(command: string, env: Record<string, string>): string {
  return [...Object.entries(env).map(([key, value]) => `export ${key}=${shellQuote(value)}`), command].join('\n');
}
