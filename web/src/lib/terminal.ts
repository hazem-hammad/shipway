/** What a command printed, made ready to be shown as plain text. */

/** The page keeps this much of one command's output: the end of it. */
export const MAX_KEPT = 200_000;

export function appendOutput(output: string, text: string): string {
  const all = output + text;
  return all.length > MAX_KEPT ? all.slice(-MAX_KEPT) : all;
}

// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

/** Without colour codes, and with a line that was written over (a progress bar) as it was last. */
export function cleanOutput(output: string): string {
  return output
    .replace(ESCAPES, '')
    .replace(/\r+\n/g, '\n')
    .replace(/[^\n]*\r(?=[^\n])/g, '')
    .replace(/[\r\n]+$/, '');
}
