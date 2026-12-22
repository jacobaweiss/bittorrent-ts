import type { KeyInput } from '../dashboard';
import { Key, KeyReader } from './keys';

/** The part of a terminal's output that a full-screen view needs. */
export interface TerminalOutput {
  write(text: string): unknown;
  columns?: number;
  rows?: number;
  on?(event: 'resize', listener: () => void): unknown;
  off?(event: 'resize', listener: () => void): unknown;
}

/** Drawing again for new data waits at least this long after the last drawing, against flicker over SSH. */
export const MIN_REDRAW_MS = 250;

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[?2004h'; // alternate screen, cursor hidden, cleared, pastes marked
const LEAVE = '\x1b[?2004l\x1b[?25h\x1b[?1049l'; // pastes as typed, cursor shown, main screen back as it was
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

export interface ScreenOptions {
  input: KeyInput;
  output: TerminalOutput;
  /** The lines to show, at most `height` of them and none wider than `width`. */
  render(size: { width: number; height: number }): string[];
  /** Where to show the cursor after drawing, from 0, as in a text field; hidden when undefined. */
  cursor?(): { row: number; col: number } | undefined;
  onKey(key: Key): void;
  minRedrawMs?: number;
}

/**
 * The whole terminal, for as long as it's open: the alternate screen, with
 * the cursor hidden (unless a text field wants it) and the input in raw
 * mode. Only the lines that changed since the last drawing are written. `close()` gives the terminal back as it
 * was; `restoreOnExit` makes sure that happens however the process ends.
 */
export class Screen {
  private drawn: string[] = [];
  private lastDraw = 0;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private cursorShown = false;
  private readonly keys = new KeyReader();
  private readonly onData = (data: string | Buffer): void => {
    for (const key of this.keys.read(data.toString())) {
      if (this.closed) return;
      this.options.onKey(key);
    }
    this.drawNow();
  };
  private readonly onResize = (): void => {
    this.drawn = []; // the terminal may have moved or wrapped anything
    this.options.output.write('\x1b[2J');
    this.drawNow();
  };

  constructor(private readonly options: ScreenOptions) {
    const { input, output } = options;
    output.write(ENTER);
    input.setRawMode?.(true);
    input.setEncoding?.('utf8');
    input.on('data', this.onData);
    input.resume();
    output.on?.('resize', this.onResize);
  }

  /** The room to draw in. The last column is left free: writing there makes some terminals wrap. */
  get size(): { width: number; height: number } {
    const { columns, rows } = this.options.output;
    return { width: Math.max(1, (columns || 80) - 1), height: Math.max(1, rows || 24) };
  }

  /** Draws again soon, for new data: at once if the last drawing was long enough ago. */
  update(): void {
    if (this.closed || this.timer) return;
    const wait = this.lastDraw + (this.options.minRedrawMs ?? MIN_REDRAW_MS) - Date.now();
    if (wait <= 0) {
      this.drawNow();
    } else {
      this.timer = setTimeout(() => this.drawNow(), wait);
    }
  }

  /** Draws again now, for a key press or a resize, which shouldn't wait. */
  drawNow(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.lastDraw = Date.now();
    const size = this.size;
    const lines = this.options.render(size).slice(0, size.height);
    let out = '';
    for (let i = 0; i < Math.max(lines.length, this.drawn.length); i += 1) {
      const line = lines[i] ?? '';
      if (line !== this.drawn[i]) out += `\x1b[${i + 1};1H${line}\x1b[0m\x1b[K`;
    }
    this.drawn = lines;
    const cursor = this.options.cursor?.();
    if (cursor) {
      // Hidden while the lines are written, so that it doesn't flicker across the screen.
      const at = `\x1b[${cursor.row + 1};${cursor.col + 1}H`;
      out = out === '' ? at : `${this.cursorShown ? HIDE_CURSOR : ''}${out}${at}`;
      out += SHOW_CURSOR;
      this.cursorShown = true;
    } else if (this.cursorShown) {
      out = HIDE_CURSOR + out;
      this.cursorShown = false;
    }
    if (out !== '') this.options.output.write(out);
  }

  /** Gives the terminal back as it was. Safe to call more than once, and from an `exit` handler. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    const { input, output } = this.options;
    output.off?.('resize', this.onResize);
    input.off('data', this.onData);
    try {
      input.setRawMode?.(false);
    } catch {
      // the terminal is gone
    }
    input.pause();
    output.write(LEAVE);
  }
}

/** What `restoreOnExit` listens on: `process`, or a stand-in in tests. */
export interface ProcessLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Restores the terminal however the process ends: on a normal exit, on
 * SIGTERM, SIGHUP or SIGINT (which `onSignal` turns into a quit), and on a
 * crash, which is reported on the main screen afterwards. Returns a function
 * that stops listening.
 */
export function restoreOnExit(
  screen: Screen,
  { onSignal, onCrash, proc = process }: { onSignal(signal: NodeJS.Signals): void; onCrash(err: unknown): void; proc?: ProcessLike },
): () => void {
  const onExit = (): void => screen.close();
  const crash = (err: unknown): void => {
    screen.close();
    onCrash(err);
  };
  proc.on('exit', onExit);
  proc.on('uncaughtException', crash);
  proc.on('unhandledRejection', crash);
  SIGNALS.forEach((signal) => proc.on(signal, onSignal));
  return () => {
    proc.off('exit', onExit);
    proc.off('uncaughtException', crash);
    proc.off('unhandledRejection', crash);
    SIGNALS.forEach((signal) => proc.off(signal, onSignal));
  };
}
