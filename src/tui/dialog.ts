import { charWidth, padEnd, stripColor, truncate, visibleWidth } from '../text-width';
import { Theme } from '../theme';
import { Key } from './keys';
import { marker } from './show-tabs';

/** Where a text field wants the terminal's cursor, from 0. */
export interface CursorAt {
  row: number;
  col: number;
}

/** What a dialog draws: its lines (blank ones may go when room is short), and the cursor in them. */
export interface DialogBody {
  title: string;
  lines: string[];
  cursor?: CursorAt;
}

/**
 * A dialog over the dashboard (Story 43). While one is open, every key goes
 * to it, and Esc always closes it. It draws a body in the room it's given;
 * `overlay` puts that in a box over the screen.
 */
export interface Dialog {
  readonly closed: boolean;
  handleKey(key: Key): void;
  /** At most `height` lines of at most `width` columns. */
  render(width: number, height: number, theme: Theme): DialogBody;
}

/** The marker in front of a dialog's focused line, as in the list, and the space after it. */
export function focusMark(focused: boolean, theme: Theme): string {
  return `${marker(focused, theme)} `;
}

/** Choices one under the other, for dialogs: moved through with the arrows or Tab, and chosen with Enter. */
export class ChoiceList {
  constructor(
    private readonly count: number,
    public index = 0,
  ) {}

  /** The choice made, if `key` made one. */
  handleKey(key: Key): number | undefined {
    if (key === 'enter') return this.index;
    if (key === 'up' || key === 'k') this.index = Math.max(0, this.index - 1);
    else if (key === 'down' || key === 'j') this.index = Math.min(this.count - 1, this.index + 1);
    else if (key === 'tab') this.index = (this.index + 1) % this.count;
    else if (key === 'shift-tab') this.index = (this.index + this.count - 1) % this.count;
    return undefined;
  }

  render(labels: readonly string[], theme: Theme): string[] {
    return labels.map((label, i) => focusMark(i === this.index, theme) + label);
  }
}

/** The widest a box gets: room for a long path, without stretching across a wide terminal. */
export const MAX_BOX_WIDTH = 78;

/**
 * Draws `body` in a box in the middle of `screen`, whose other lines are
 * dimmed, as the screen behind a dialog. Nothing is wider than `width` or
 * lower than `height`. When the dialog closes, the screen drawn without it
 * is the same as before it opened.
 */
export function overlay(screen: string[], dialog: Dialog, width: number, height: number, theme: Theme): { lines: string[]; cursor?: CursorAt } {
  const boxWidth = Math.min(width, MAX_BOX_WIDTH);
  const inner = Math.max(1, boxWidth - 4);
  const body = dialog.render(inner, Math.max(1, height - 2), theme);
  const { lines, cursor } = fit(body, Math.max(1, height - 2));
  const plain = theme.symbols.barFull === '#'; // no Unicode
  const [h, v, tl, tr, bl, br] = plain ? ['-', '|', '+', '+', '+', '+'] : ['─', '│', '┌', '┐', '└', '┘'];
  const title = body.title === '' ? '' : truncate(` ${body.title} `, Math.max(0, boxWidth - 4));
  const top = `${tl}${h}${title}${h.repeat(Math.max(0, boxWidth - 3 - visibleWidth(title)))}${tr}`;
  const box = [top, ...lines.map((line) => `${v} ${padEnd(line, inner)} ${v}`), `${bl}${h.repeat(Math.max(0, boxWidth - 2))}${br}`].map((line) =>
    truncate(line, width),
  );
  const row = Math.max(0, Math.floor((height - box.length) / 2));
  const col = Math.max(0, Math.floor((width - boxWidth) / 2));
  const out = Array.from({ length: height }, (_, i) => truncate(theme.dim(stripColor(screen[i] ?? '')), width));
  box.slice(0, height).forEach((line, i) => {
    const behind = stripColor(screen[row + i] ?? '');
    const left = padEnd(columns(behind, 0, col), col);
    const right = columns(behind, col + boxWidth, width);
    out[row + i] = truncate(`${theme.dim(left)}${line}${theme.dim(right)}`, width);
  });
  return {
    lines: out,
    ...(cursor && row + 1 + cursor.row < height && { cursor: { row: row + 1 + cursor.row, col: Math.min(width - 1, col + 2 + cursor.col) } }),
  };
}

/** The body in `height` lines: without its blank lines if that's what it takes, then cut. */
function fit(body: DialogBody, height: number): { lines: string[]; cursor?: CursorAt } {
  let lines = body.lines;
  let cursor = body.cursor;
  if (lines.length > height) {
    const kept = lines.map((line, i) => ({ line, i })).filter(({ line, i }) => line !== '' || i === cursor?.row);
    if (cursor) cursor = { ...cursor, row: kept.findIndex(({ i }) => i === cursor?.row) };
    lines = kept.map(({ line }) => line);
  }
  if (cursor && cursor.row >= height) cursor = undefined;
  return { lines: lines.slice(0, height), ...(cursor && { cursor }) };
}

/** The columns `from` to `to` of plain text, with a space for half of a wide character. */
function columns(text: string, from: number, to: number): string {
  let out = '';
  let at = 0;
  for (const char of text) {
    const w = charWidth(char.codePointAt(0) as number);
    if (at >= from && at + w <= to) out += char;
    else if (at < to && at + w > from) out += ' '.repeat(Math.min(at + w, to) - Math.max(at, from));
    at += w;
    if (at >= to) break;
  }
  return out;
}

/**
 * Plain `text` in lines of at most `width` columns, broken at spaces where
 * it can be, and at most `max` of them, the last ending in `…` if cut. For
 * messages that must be read whole, such as an error with a long path.
 */
export function wrapText(text: string, width: number, max = 4): string[] {
  const lines: string[] = [];
  let line = '';
  const push = (): void => {
    lines.push(line);
    line = '';
  };
  for (const word of text.split(' ')) {
    const candidate = line === '' ? word : `${line} ${word}`;
    if (visibleWidth(candidate) <= width) {
      line = candidate;
      continue;
    }
    if (line !== '') push();
    // A word longer than a line, such as a path: cut it by columns.
    let rest = word;
    while (visibleWidth(rest) > width) {
      let cut = '';
      for (const char of rest) {
        if (visibleWidth(cut + char) > width) break;
        cut += char;
      }
      if (cut === '') break;
      lines.push(cut);
      rest = rest.slice(cut.length);
    }
    line = rest;
  }
  if (line !== '') push();
  if (lines.length <= max) return lines;
  const last = lines[max - 1] as string;
  return [...lines.slice(0, max - 1), visibleWidth(last) < width ? `${last}…` : truncate(`${last}…`, width)];
}
