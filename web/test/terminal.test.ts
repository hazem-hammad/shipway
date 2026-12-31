/** The terminal page's own rules: colours, history, suggestions and what asks first. */
import { describe, expect, it } from 'vitest';
import { MAX_HISTORY, addToHistory, coloredOutput, dangerOf, elapsed, joinLines, readHistory, readyCommands, suggest } from '../src/lib/terminal';

const none = { artisan: false, seeders: [], scripts: [], prisma: false };
const text = (output: string) => coloredOutput(output).map((span) => span.text).join('');

describe('colours', () => {
  it('reads the basic ones and leaves the text as it is', () => {
    expect(coloredOutput('a \u001b[32mok\u001b[0m b')).toEqual([{ text: 'a ' }, { text: 'ok', color: 'green' }, { text: ' b' }]);
    expect(coloredOutput('\u001b[1;91mno\u001b[22m!\u001b[39m.')).toEqual([{ text: 'no', color: 'red', bold: true }, { text: '!', color: 'red' }, { text: '.' }]);
  });

  it('is never more than text', () => {
    expect(coloredOutput('<img src=x onerror=alert(1)>')).toEqual([{ text: '<img src=x onerror=alert(1)>' }]);
  });

  it('skips long colour codes whole, backgrounds, and every other escape', () => {
    expect(coloredOutput('\u001b[38;5;31mx\u001b[48;2;31;32;33my\u001b[2K\u001b]0;title\u0007z')).toEqual([{ text: 'xyz' }]);
    expect(coloredOutput('\u001b[38;5;2mx')).toEqual([{ text: 'x', color: 'green' }]);
  });

  it('keeps the last state of a line written over, with its colour', () => {
    expect(text('10%\r50%\r100%\r\ndone\n')).toBe('100%\ndone');
    expect(coloredOutput('\u001b[32m10%\r20%')).toEqual([{ text: '20%', color: 'green' }]);
  });
});

describe('history', () => {
  it('keeps each command once, the newest last, and only so many', () => {
    expect(addToHistory(['ls', 'pwd'], 'ls')).toEqual(['pwd', 'ls']);
    const full = Array.from({ length: MAX_HISTORY }, (_, index) => `echo ${String(index)}`);
    expect(addToHistory(full, 'ls')).toHaveLength(MAX_HISTORY);
    expect(addToHistory(full, 'ls').at(-1)).toBe('ls');
  });

  it('starts empty when what is stored is not a history', () => {
    for (const stored of [null, '', '{', '{}', '"ls"']) expect(readHistory(stored)).toEqual([]);
    expect(readHistory('["ls",5,null,"pwd"]')).toEqual(['ls', 'pwd']);
  });
});

describe('ready-made commands', () => {
  const commands = (project: Parameters<typeof readyCommands>[0], found = none) => readyCommands(project, found).map((ready) => ready.command);

  it('fits the project', () => {
    const laravel = commands({ type: 'php', nodeVersion: null }, { ...none, artisan: true, seeders: ['DatabaseSeeder', 'RoleSeeder'] });
    expect(laravel).toContain('php artisan migrate --force');
    expect(laravel).toContain('php artisan db:seed --class=RoleSeeder --force');
    expect(laravel).toContain('php -v');
    expect(commands({ type: 'php', nodeVersion: null }).some((command) => command.includes('artisan'))).toBe(false);

    const node = commands({ type: 'nextjs', nodeVersion: '22' }, { ...none, scripts: ['dev', 'build', 'start', 'start:prod', 'seed'], prisma: true });
    expect(node).toEqual(expect.arrayContaining(['npm run build', 'npm run seed', 'npx prisma migrate deploy', 'node -v']));
    // These never end, and the app itself already runs.
    expect(node.filter((command) => /\b(dev|start)\b/.test(command))).toEqual([]);

    expect(commands({ type: 'python', nodeVersion: null }, { ...none, django: true })).toEqual(expect.arrayContaining(['python manage.py migrate', 'pip list']));

    expect(commands({ type: 'static', nodeVersion: null })).toEqual(['du -sh .', 'ls -la']);
  });
});

describe('suggestions', () => {
  const ready = [
    { command: 'php artisan migrate --force', about: 'Run new migrations' },
    { command: 'php artisan migrate:status', about: 'Which migrations ran' },
  ];

  it('puts what was run before first, then the ready-made ones, each once', () => {
    expect(suggest('php', ['php -v', 'ls', 'php artisan migrate:status'], ready)).toEqual(['php artisan migrate:status', 'php -v', 'php artisan migrate --force']);
  });

  it('finds a word in the middle after the ones that start with it', () => {
    expect(suggest('migrate', ['migrate-x'], ready)).toEqual(['migrate-x', 'php artisan migrate --force', 'php artisan migrate:status']);
  });

  it('is silent for an empty line and for what is already there', () => {
    expect(suggest('  ', ['ls'], ready)).toEqual([]);
    expect(suggest('php artisan migrate:status', [], ready)).toEqual([]);
  });
});

describe('what asks first', () => {
  it.each([
    'php artisan migrate:fresh --seed --force', 'php artisan migrate:rollback', 'php artisan migrate:refresh', 'php artisan migrate:reset', 'php artisan db:wipe --force',
    'rm -rf storage/logs', 'cd storage && rm -r logs', 'rm logs -fr', 'rm --recursive x', 'find . -name "*.log" -delete', 'npx prisma migrate reset', 'npx prisma db push --accept-data-loss',
    'npm run db:reset', 'php artisan tinker --execute="DB::statement(\'DROP TABLE users\')"', 'php artisan tinker --execute="App\\Models\\User::truncate();"', 'mysql -e "delete from users"',
    'php artisan queue:clear', 'PHP ARTISAN MIGRATE:FRESH', 'npx sequelize db:migrate:undo:all', 'php artisan  migrate:fresh',
  ])('%s', (command) => {
    expect(dangerOf(command)).not.toBeNull();
  });

  it.each(['php artisan migrate --force', 'php artisan migrate:status', 'php artisan cache:clear', 'php artisan config:clear', 'ls -rf', 'npm run format', 'npm run build', 'rm old.txt', 'echo farm -rf', 'php artisan queue:restart', 'npx prisma migrate deploy'])('not: %s', (command) => {
    expect(dangerOf(command)).toBeNull();
  });
});

describe('small things', () => {
  it('says how long a command took', () => {
    expect([elapsed(40), elapsed(1240), elapsed(12_000), elapsed(102_000)]).toEqual(['0.1s', '1.2s', '12s', '1m 42s']);
  });

  it('joins pasted lines into one command', () => {
    expect(joinLines('cd storage\n\n# a note\nls -la\n')).toBe('cd storage && ls -la');
    expect(joinLines('php artisan migrate \\\n  --force')).toBe('php artisan migrate --force');
  });
});
