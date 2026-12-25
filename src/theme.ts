import { styleText } from 'util';

/** Every color the CLI uses. Without `color`, all of them leave text as it is. */
export interface Theme {
  readonly color: boolean;
  /** Characters with a meaning, in ASCII where the terminal may not have better ones. */
  readonly symbols: Symbols;
  heading(text: string): string;
  label(text: string): string;
  name(text: string): string;
  good(text: string): string;
  download(text: string): string;
  upload(text: string): string;
  warning(text: string): string;
  error(text: string): string;
  dim(text: string): string;
  /** A selected row's key part, in reverse video. Without color the row's `❯` marker shows it alone. */
  selected(text: string): string;
  /** A progress bar for a fraction from 0 to 1. */
  bar(fraction: number, width: number, kind: 'download' | 'upload' | 'good'): string;
}

export interface Symbols {
  downloading: string;
  waiting: string;
  paused: string;
  finished: string;
  /** Needs the user. */
  attention: string;
  selected: string;
  barFull: string;
  barEmpty: string;
}

const UNICODE: Symbols = { downloading: '↓', waiting: '…', paused: '‖', finished: '✓', attention: '!', selected: '❯', barFull: '━', barEmpty: '─' };
const ASCII: Symbols = { downloading: 'v', waiting: '.', paused: '=', finished: '*', attention: '!', selected: '>', barFull: '#', barEmpty: '-' };

type Style = 'cyan' | 'magenta' | 'green' | 'yellow' | 'red' | 'bold' | 'dim' | 'inverse';

export function createTheme(color: boolean, unicode = true): Theme {
  const symbols = unicode ? UNICODE : ASCII;
  // Only basic styles, which take the colors the user's terminal is set to. `themeFor` has already looked at the stream.
  const style = (name: Style) => (text: string): string => (color && text !== '' ? styleText(name, text, { validateStream: false }) : text);
  const colors = { download: style('cyan'), upload: style('magenta'), good: style('green') };
  const dim = style('dim');
  return {
    color,
    symbols,
    heading: style('bold'),
    label: dim,
    name: style('bold'),
    ...colors,
    warning: style('yellow'),
    error: style('red'),
    dim,
    selected: style('inverse'),
    bar(fraction, width, kind) {
      const filled = filledCells(fraction, width);
      return colors[kind](symbols.barFull.repeat(filled)) + dim(symbols.barEmpty.repeat(width - filled));
    },
  };
}

/** How much of a bar is filled: all of it only when it's all there. */
export function filledCells(fraction: number, width: number): number {
  return fraction >= 1 ? width : Math.min(Math.max(0, width - 1), Math.round(Math.max(0, fraction) * width));
}

export const PLAIN_THEME = createTheme(false);

/** An output stream, as far as colors go. A real terminal has `hasColors`. */
export interface ColorStream {
  isTTY?: boolean;
  hasColors?(env?: object): boolean;
}

export interface ThemeChoice {
  /** `false` for `--no-color`. */
  color: boolean;
  env?: NodeJS.ProcessEnv;
  /** Uses color wherever it's allowed, whatever the stream says it can show (tests). */
  forceColor?: boolean;
}

/**
 * The theme for one output stream: color only on a terminal that has it (or
 * with `FORCE_COLOR`, which `hasColors` knows), and only if the user hasn't
 * turned it off (https://no-color.org).
 */
export function themeFor(stream: ColorStream, { color, env = process.env, forceColor = false }: ThemeChoice): Theme {
  const allowed = stream.isTTY === true && color && !env['NO_COLOR'] && env['TERM'] !== 'dumb';
  return createTheme(allowed && (forceColor || stream.hasColors?.(env) === true), hasUnicode(env));
}

/** Whether the terminal can be expected to show more than ASCII: not the Linux console, old Windows ones, or a locale that says otherwise. */
export function hasUnicode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return Boolean(env['WT_SESSION'] || env['TERM_PROGRAM'] || env['TERM']);
  const locale = env['LC_ALL'] || env['LC_CTYPE'] || env['LANG'];
  return env['TERM'] !== 'linux' && (!locale || /utf-?8/i.test(locale));
}

/** Removes control characters. Names from torrents and peers must not be able to send terminal escapes. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}
