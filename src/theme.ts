import chalk = require('chalk');

/** Every color the CLI uses. With `level` 0, all of them leave text as it is. */
export interface Theme {
  /** 0: no color. 1-3: 16, 256, or 16 million colors. */
  readonly level: ColorLevel;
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

export type ColorLevel = 0 | 1 | 2 | 3;

export function createTheme(level: ColorLevel): Theme {
  const c = new chalk.Instance({ level });
  const colors = { download: c.cyan, upload: c.magenta, good: c.green };
  return {
    level,
    heading: c.bold,
    label: c.dim,
    name: c.bold,
    ...colors,
    warning: c.yellow,
    error: c.red,
    dim: c.dim,
    selected: c.inverse,
    bar(fraction, width, kind) {
      const filled = filledCells(fraction, width);
      return colors[kind]('━'.repeat(filled)) + c.dim('─'.repeat(width - filled));
    },
  };
}

/** How much of a bar is filled: all of it only when it's all there. */
export function filledCells(fraction: number, width: number): number {
  return fraction >= 1 ? width : Math.min(Math.max(0, width - 1), Math.round(Math.max(0, fraction) * width));
}

export const PLAIN_THEME = createTheme(0);

export interface ColorChoice {
  isTTY: boolean;
  /** `--no-color`. */
  disabled: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Color only on a terminal, and only if the user hasn't turned it off (https://no-color.org). */
export function chooseColorLevel(choice: ColorChoice): ColorLevel {
  return colorAllowed(choice) ? chalk.level : 0;
}

/** A terminal, no `--no-color`, no `NO_COLOR`, and not `TERM=dumb`. */
function colorAllowed({ isTTY, disabled, env = process.env }: ColorChoice): boolean {
  return isTTY && !disabled && !env['NO_COLOR'] && env['TERM'] !== 'dumb';
}

export interface ThemeChoice {
  /** `false` for `--no-color`. */
  color: boolean;
  env?: NodeJS.ProcessEnv;
  /** Forces a level where color is allowed (tests). Default: what the terminal supports. */
  colorLevel?: ColorLevel;
}

/** The theme for one output stream: color only where `chooseColorLevel` allows it. */
export function themeFor(stream: { isTTY?: boolean }, { color, env = process.env, colorLevel }: ThemeChoice): Theme {
  const allowed = colorAllowed({ isTTY: stream.isTTY === true, disabled: !color, env });
  return createTheme(allowed ? (colorLevel ?? chalk.level) : 0);
}

/** Removes control characters. Names from torrents and peers must not be able to send terminal escapes. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}
