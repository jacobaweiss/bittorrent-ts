import { chooseColorLevel, createTheme, PLAIN_THEME, printable } from '../src/theme';

describe('chooseColorLevel', () => {
  it.each([
    ['output that is not a terminal', { isTTY: false, disabled: false, env: {} }],
    ['--no-color', { isTTY: true, disabled: true, env: {} }],
    ['NO_COLOR', { isTTY: true, disabled: false, env: { NO_COLOR: '1' } }],
    ['a dumb terminal', { isTTY: true, disabled: false, env: { TERM: 'dumb' } }],
  ])('uses no color for %s', (_label, choice) => {
    expect(chooseColorLevel(choice)).toBe(0);
  });
});

describe('createTheme', () => {
  it('leaves text alone at level 0', () => {
    expect(PLAIN_THEME.error('x') + PLAIN_THEME.name('y') + PLAIN_THEME.dim('z')).toBe('xyz');
  });

  it('keeps bars within their width', () => {
    const width = (fraction: number) => PLAIN_THEME.bar(fraction, 10, 'upload');
    expect(width(0)).toBe('─'.repeat(10));
    expect(width(0.5)).toBe('━'.repeat(5) + '─'.repeat(5));
    expect(width(3.2)).toBe('━'.repeat(10)); // uploaded more than the torrent's size
    expect(createTheme(1).bar(1, 2, 'good')).toContain('\x1b[32m━━');
  });
});

it('removes terminal escapes and text direction changes from names', () => {
  expect(printable('a\x1b[31mb\r\n\u202egpj.exe\u009bx')).toBe('a[31mbgpj.exex');
});
