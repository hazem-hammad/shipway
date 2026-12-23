/** Turning what is typed in the options cards into values, and back. */

/** One entry per line; blank lines are dropped. */
export function lines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** A whole number within limits; `null` for an empty box; `undefined` for anything else. */
export function wholeNumber(text: string, min: number, max: number): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= min && value <= max ? value : undefined;
}

export interface Redirect {
  from: string;
  to: string;
  permanent: boolean;
}

export function redirectsToText(redirects: readonly Redirect[]): string {
  return redirects.map((item) => `${item.from} ${item.to}${item.permanent ? '' : ' 302'}`).join('\n');
}

/** `/old /new`, one per line, with `302` at the end for a temporary one. A string is the problem. */
export function parseRedirects(text: string): Redirect[] | string {
  const result: Redirect[] = [];
  for (const line of lines(text)) {
    const [from = '', to = '', code = '301', ...rest] = line.split(/\s+/);
    if (!from.startsWith('/')) return `"${line}" must start with a path such as /old`;
    if (!/^(\/|https?:\/\/)/.test(to)) return `"${line}" needs a path or a full address to go to`;
    if ((code !== '301' && code !== '302') || rest.length > 0) return `"${line}" can end with 301 or 302 only`;
    result.push({ from, to, permanent: code === '301' });
  }
  return result;
}
