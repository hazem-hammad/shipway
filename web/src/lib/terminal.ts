/** The rules of the terminal page: what a command printed, what was run before, and what to suggest. */
import type { ConsoleCommands, Project } from '../api';
import { formatDuration } from './format';

/** The page keeps this much of one command's output: the end of it. */
export const MAX_KEPT = 200_000;

export function appendOutput(output: string, text: string): string {
  const all = output + text;
  return all.length > MAX_KEPT ? all.slice(-MAX_KEPT) : all;
}

// ---- output ----

export type TermColor = 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'gray';

export interface OutputSpan {
  text: string;
  color?: TermColor;
  bold?: true;
}

// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const COLOR_CODE = /\u001b\[([0-9;]*)m/g;
/** Black and white are the colour of the text: black could not be read on the screen. */
const COLORS: readonly (TermColor | undefined)[] = [undefined, 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', undefined];

/** The output with only its colour codes left, and a line that was written over (a progress bar) as it was last. */
function settle(output: string): string {
  return output
    .replace(ESCAPES, (code) => (code.startsWith('\u001b[') && code.endsWith('m') ? code : ''))
    .replace(/\r+\n/g, '\n')
    .replace(/[^\n]*\r(?=[^\n])/g, (written) => (written.match(COLOR_CODE) ?? []).join(''));
}

/** Without colour codes. */
export function cleanOutput(output: string): string {
  return settle(output).replace(ESCAPES, '').replace(/[\r\n]+$/, '');
}

/** The output as pieces of plain text, each with its colour. The page shows them as text, never as HTML. */
export function coloredOutput(output: string): OutputSpan[] {
  const spans: OutputSpan[] = [];
  let color: TermColor | undefined;
  let bold = false;
  const add = (text: string): void => {
    if (text === '') return;
    const last = spans.at(-1);
    if (last && last.color === color && (last.bold ?? false) === bold) last.text += text;
    else spans.push({ text, ...(color && { color }), ...(bold && { bold }) });
  };

  const settled = settle(output).replace(/[\r\n]+$/, '');
  let from = 0;
  for (const match of settled.matchAll(COLOR_CODE)) {
    add(settled.slice(from, match.index));
    from = match.index + match[0].length;
    const codes = match[1]!.split(';').map(Number);
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i]!;
      if (code === 0) {
        color = undefined;
        bold = false;
      } else if (code === 1) bold = true;
      else if (code === 22) bold = false;
      else if (code === 39) color = undefined;
      else if (code >= 30 && code <= 37) color = COLORS[code - 30];
      else if (code === 90) color = 'gray';
      else if (code > 90 && code <= 97) color = COLORS[code - 90];
      else if (code === 38 || code === 48) {
        // `38;5;n` is one of 256 colours and `38;2;r;g;b` any: only the first eight are known here.
        const indexed = codes[i + 1] === 5;
        if (code === 38) color = indexed ? COLORS[codes[i + 2] ?? 0] : undefined;
        i += indexed ? 2 : 4;
      }
    }
  }
  add(settled.slice(from));
  return spans;
}

/** How long a command took: with a decimal while that says something. */
export function elapsed(ms: number): string {
  return ms < 10_000 ? `${Math.max(0.1, ms / 1000).toFixed(1)}s` : formatDuration(ms);
}

// ---- the line ----

/** Pasted lines as one command: each is run after the one before it worked. */
export function joinLines(text: string): string {
  return text
    .replace(/\s*\\\r?\n\s*/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .join(' && ');
}

export const MAX_HISTORY = 100;

/** Only commands are kept, in this browser. What they printed never is. */
export function readHistory(stored: string | null): string[] {
  try {
    const list: unknown = JSON.parse(stored ?? '[]');
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string').slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

export function addToHistory(history: readonly string[], command: string): string[] {
  return [...history.filter((item) => item !== command), command].slice(-MAX_HISTORY);
}

// ---- suggestions ----

export interface ReadyCommand {
  command: string;
  about: string;
}

/** Scripts that never end. The app they would start is already running. */
const LONG_RUNNING = /^(dev|start|serve|preview|watch)([:.-]|$)/;

export function readyCommands(project: Pick<Project, 'type' | 'nodeVersion'>, found: ConsoleCommands): ReadyCommand[] {
  const ready: ReadyCommand[] = [];
  if (found.artisan) {
    ready.push(
      { command: 'php artisan migrate --force', about: 'Run new migrations' },
      { command: 'php artisan migrate:status', about: 'See which migrations ran' },
      { command: 'php artisan cache:clear', about: 'Clear the app cache' },
      { command: 'php artisan config:clear', about: 'Clear the cached config' },
      { command: 'php artisan queue:restart', about: 'Restart the queue workers' },
      { command: 'php artisan tinker --execute="echo App\\Models\\User::count();"', about: 'Run one line of PHP' },
      ...found.seeders.map((name) => ({ command: `php artisan db:seed --class=${name} --force`, about: `Run ${name}` })),
    );
  }
  ready.push(...found.scripts.filter((name) => !LONG_RUNNING.test(name)).map((name) => ({ command: `npm run ${name}`, about: 'From package.json' })));
  if (found.prisma) {
    ready.push({ command: 'npx prisma migrate deploy', about: 'Run new migrations' }, { command: 'npx prisma migrate status', about: 'See which migrations ran' });
  }
  if (found.django) {
    ready.push(
      { command: 'python manage.py migrate', about: 'Run new migrations' },
      { command: 'python manage.py showmigrations', about: 'See which migrations ran' },
      { command: 'python manage.py check --deploy', about: 'Check the settings for production' },
    );
  }
  ready.push({ command: 'du -sh .', about: 'Size of the release' }, { command: 'ls -la', about: 'List the files' });
  if (project.type === 'php') ready.push({ command: 'php -v', about: 'PHP version' });
  else if (project.type === 'python') ready.push({ command: 'python -V', about: 'Python version' }, { command: 'pip list', about: 'Installed packages' });
  else if (project.nodeVersion) ready.push({ command: 'node -v', about: 'Node version' });
  return ready;
}

const MAX_SUGGESTIONS = 5;

/** What the typed text may become: commands that start with it, then those that contain it, newest first. */
export function suggest(typed: string, history: readonly string[], ready: readonly ReadyCommand[]): string[] {
  const text = typed.trimStart();
  if (text.trim() === '') return [];
  const known = [...new Set([...[...history].reverse(), ...ready.map((item) => item.command)])].filter((command) => command !== text.trimEnd());
  const starts = known.filter((command) => command.startsWith(text));
  const contains = known.filter((command) => !command.startsWith(text) && command.toLowerCase().includes(text.trim().toLowerCase()));
  return [...starts, ...contains].slice(0, MAX_SUGGESTIONS);
}

// ---- what asks first ----

const DROPS = 'It can delete tables and their data.';
const DELETES_FILES = 'It deletes files, and they do not come back.';
const DANGERS: readonly (readonly [RegExp, string])[] = [
  [/\bmigrate:(fresh|refresh|reset)\b|\bdb:(wipe|drop)\b|\bschema:drop\b/, 'It deletes every table and its data.'],
  [/\bprisma\s+migrate\s+reset\b|\bprisma\s+db\s+push\b.*--(force-reset|accept-data-loss)\b/, 'It deletes every table and its data.'],
  [/\bmanage\.py\s+(flush|reset_db)\b/, 'It deletes the data of every table.'],
  [/\bmigrate:(rollback|undo|down)\b/, 'It undoes migrations, which can delete tables and their data.'],
  [/\bdrop\s+(table|database|schema|column|view)\b|\btruncate\b|\bdelete\s+from\b|(->|::)\s*(delete|forceDelete|destroy)\s*\(/i, DROPS],
  [/(^|[\s;&|(/])rm\s([^;&|]*\s)?(-[a-z]*[rf]|--recursive\b|--force\b)/i, DELETES_FILES],
  [/\bfind\b.*\s-delete\b|\bgit\s+clean\b|\bgit\s+reset\b.*--hard\b|\bshred\b/, DELETES_FILES],
  [/\b(queue|horizon):(clear|flush)\b|\bflush(all|db)\b/, 'It deletes what is waiting in the queue or the cache.'],
  [/\b(npm|npx|pnpm|yarn|bun)\b.*[\s:._-](reset|drop|wipe|fresh|destroy|nuke)\b/, 'Its name says that it deletes data.'],
];

/**
 * What a command would destroy, or `null`. It catches a slip of the hand and is no protection: what a
 * command can reach is decided on the server.
 */
export function dangerOf(command: string): string | null {
  const text = command.toLowerCase();
  return DANGERS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}
