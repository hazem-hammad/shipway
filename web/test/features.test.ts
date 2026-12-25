import { describe, expect, it } from 'vitest';
import { formatBytes } from '../src/lib/format';
import { MAX_KEPT, appendOutput, cleanOutput } from '../src/lib/terminal';
import { alertText, segments } from '../src/lib/usage';

describe('terminal output', () => {
  it('drops colours and keeps the last state of a line written over', () => {
    expect(cleanOutput('\u001b[32mok\u001b[0m\r\n10%\r50%\r100%\ndone\n')).toBe('ok\n100%\ndone');
  });

  it('keeps the end of a very long output', () => {
    expect(appendOutput('x'.repeat(MAX_KEPT), 'end')).toHaveLength(MAX_KEPT);
    expect(appendOutput('x'.repeat(MAX_KEPT), 'end').endsWith('end')).toBe(true);
  });
});

describe('usage', () => {
  it('breaks the line where nothing was measured or the server was off', () => {
    const at = (minute: number, value: number | null) => ({ at: minute * 60_000, value });
    const runs = segments([at(0, 1), at(5, 2), at(10, null), at(15, 3), at(20, 4), at(25, 4), at(200, 5)]);
    expect(runs.map((run) => run.map((point) => point.value))).toEqual([[1, 2], [3, 4, 4], [5]]);
  });

  it('names what is down', () => {
    expect(alertText({ part: 'app', kind: 'restarting' })).toBe('The app has kept restarting');
    expect(alertText({ part: 'worker:queue', kind: 'down' })).toBe('The worker queue has been down');
  });

  it('writes sizes', () => {
    expect([0, 2048, 150 * 1024 ** 2, 1.5 * 1024 ** 3].map(formatBytes)).toEqual(['0 B', '2.0 KB', '150 MB', '1.5 GB']);
  });
});
