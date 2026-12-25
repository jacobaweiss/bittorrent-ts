import { createTheme, PLAIN_THEME, printable, themeFor } from '../src/theme';

describe('themeFor', () => {
  const terminal = { isTTY: true, hasColors: () => true };

  it.each([
    ['output that is not a terminal', { hasColors: () => true }, true, {}],
    ['--no-color', terminal, false, {}],
    ['NO_COLOR', terminal, true, { NO_COLOR: '1' }],
    ['a dumb terminal', terminal, true, { TERM: 'dumb' }],
    ['a terminal without colors', { isTTY: true, hasColors: () => false }, true, {}],
  ])('uses no color for %s', (_label, stream, color, env) => {
    expect(themeFor(stream, { color, env }).color).toBe(false);
  });

  it('uses color on a terminal that has it, and lets it decide by the environment it is given', () => {
    const hasColors = jest.fn((env?: object) => (env as NodeJS.ProcessEnv)['FORCE_COLOR'] === '1');
    expect(themeFor({ isTTY: true, hasColors }, { color: true, env: { FORCE_COLOR: '1' } }).color).toBe(true);
    expect(themeFor({ isTTY: true, hasColors }, { color: true, env: {} }).color).toBe(false);
  });
});

describe('createTheme', () => {
  it('leaves text alone without color', () => {
    expect(PLAIN_THEME.error('x') + PLAIN_THEME.name('y') + PLAIN_THEME.dim('z')).toBe('xyz');
  });

  it('goes back to the outer style after a nested one, and adds nothing to empty text', () => {
    const theme = createTheme(true);
    expect(theme.dim(`a ${theme.error('b')} c`)).toBe('\x1b[2ma \x1b[31mb\x1b[39m c\x1b[22m');
    expect(theme.heading(`a${theme.dim('b')}c`)).toBe('\x1b[1ma\x1b[2mb\x1b[22m\x1b[1mc\x1b[22m');
    expect(theme.error('')).toBe('');
  });

  it('keeps bars within their width', () => {
    const width = (fraction: number) => PLAIN_THEME.bar(fraction, 10, 'upload');
    expect(width(0)).toBe('─'.repeat(10));
    expect(width(0.5)).toBe('━'.repeat(5) + '─'.repeat(5));
    expect(width(3.2)).toBe('━'.repeat(10)); // uploaded more than the torrent's size
    expect(createTheme(true).bar(1, 2, 'good')).toContain('\x1b[32m━━');
  });
});

it('removes terminal escapes and text direction changes from names', () => {
  expect(printable('a\x1b[31mb\r\n\u202egpj.exe\u009bx')).toBe('a[31mbgpj.exex');
});
