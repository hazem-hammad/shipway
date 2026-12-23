import { describe, expect, it } from 'vitest';
import { lines, parseRedirects, redirectsToText, wholeNumber } from '../src/lib/options';

describe('option inputs', () => {
  it('reads one entry per line', () => {
    expect(lines(' a \n\n b\n')).toEqual(['a', 'b']);
  });

  it('tells an empty box from a wrong number', () => {
    expect(wholeNumber(' ', 1, 9)).toBeNull();
    expect(wholeNumber('5', 1, 9)).toBe(5);
    for (const bad of ['0', '10', '1.5', '-1', 'x']) expect(wholeNumber(bad, 1, 9)).toBeUndefined();
  });

  it('reads redirects and writes them back the same', () => {
    const text = '/old /new\n/sale https://example.com/x 302';
    const parsed = parseRedirects(text);
    expect(parsed).toEqual([
      { from: '/old', to: '/new', permanent: true },
      { from: '/sale', to: 'https://example.com/x', permanent: false },
    ]);
    expect(typeof parsed === 'string' ? '' : redirectsToText(parsed)).toBe(text);
    for (const bad of ['old /new', '/old', '/old new', '/old /new 307', '/a /b 301 x']) expect(typeof parseRedirects(bad)).toBe('string');
  });
});
