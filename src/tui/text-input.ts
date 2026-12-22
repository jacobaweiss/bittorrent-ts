import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { charWidth } from '../text-width';
import { printable } from '../theme';
import { Key, pasted } from './keys';

/**
 * A one-line text field for the dashboard's dialogs (Story 43): the cursor
 * moves with ←/→, Home/End and Ctrl+A/E; Backspace and Delete remove a
 * character, Ctrl+W a word, Ctrl+U everything before the cursor and Ctrl+K
 * everything after it. Pasted text goes in at the cursor without its line
 * breaks. Text longer than the field scrolls sideways to keep the cursor in
 * view, so a 2 KiB magnet link never makes it wider.
 */
export class TextInput {
  /** By code point, so that the cursor never splits a character. */
  private chars: string[];
  private cursor: number;
  /** The first character shown. */
  private offset = 0;

  constructor(value = '') {
    this.chars = [...clean(value)];
    this.cursor = this.chars.length;
  }

  get value(): string {
    return this.chars.join('');
  }

  set value(value: string) {
    this.chars = [...clean(value)];
    this.cursor = this.chars.length;
  }

  /** Whether the cursor is after the last character. */
  get atEnd(): boolean {
    return this.cursor === this.chars.length;
  }

  /** Edits for `key`. False for keys a text field doesn't use (Enter, Tab, ↑, Esc), which are the dialog's. */
  handleKey(key: Key): boolean {
    const text = pasted(key);
    if (text !== undefined) {
      this.insert(text);
      return true;
    }
    switch (key) {
      case 'left':
        this.cursor = Math.max(0, this.cursor - 1);
        return true;
      case 'right':
        this.cursor = Math.min(this.chars.length, this.cursor + 1);
        return true;
      case 'home':
      case 'ctrl-a':
        this.cursor = 0;
        return true;
      case 'end':
      case 'ctrl-e':
        this.cursor = this.chars.length;
        return true;
      case 'backspace':
        if (this.cursor > 0) {
          this.chars.splice(this.cursor - 1, 1);
          this.cursor -= 1;
        }
        return true;
      case 'delete':
        this.chars.splice(this.cursor, 1);
        return true;
      case 'ctrl-u':
        this.chars.splice(0, this.cursor);
        this.cursor = 0;
        return true;
      case 'ctrl-k':
        this.chars.splice(this.cursor);
        return true;
      case 'ctrl-w': {
        let start = this.cursor;
        while (start > 0 && this.chars[start - 1] === ' ') start -= 1;
        while (start > 0 && this.chars[start - 1] !== ' ' && this.chars[start - 1] !== '/') start -= 1;
        if (start === this.cursor && start > 0) start -= 1; // a lone "/"
        this.chars.splice(start, this.cursor - start);
        this.cursor = start;
        return true;
      }
      default:
        if ([...key].length === 1) {
          this.insert(key);
          return true;
        }
        return false;
    }
  }

  private insert(text: string): void {
    const chars = [...clean(text)];
    this.chars.splice(this.cursor, 0, ...chars);
    this.cursor += chars.length;
  }

  /**
   * The field in exactly `width` columns, and the cursor's column in it. The
   * first and last columns show `…` when the text goes on that way.
   */
  render(width: number): { text: string; cursor: number } {
    const inner = Math.max(1, width - 2);
    const widths = this.chars.map((c) => charWidth(c.codePointAt(0) as number));
    const span = (from: number, to: number): number => widths.slice(from, to).reduce((a, b) => a + b, 0);
    // Scroll as little as possible: back to the cursor, or on until it fits.
    this.offset = Math.min(this.offset, this.cursor);
    while (this.offset < this.cursor && span(this.offset, this.cursor) + (widths[this.cursor] ?? 1) > inner) this.offset += 1;
    // And back again when there's room, after deleting or a wider field.
    while (this.offset > 0 && span(this.offset - 1, this.chars.length) + 1 <= inner) this.offset -= 1;
    let shown = '';
    let used = 0;
    let end = this.offset;
    while (end < this.chars.length && used + (widths[end] as number) <= inner) {
      shown += this.chars[end];
      used += widths[end] as number;
      end += 1;
    }
    const left = this.offset > 0 ? '…' : ' ';
    const right = end < this.chars.length ? '…' : ' ';
    return { text: left + shown + ' '.repeat(inner - used) + right, cursor: 1 + span(this.offset, this.cursor) };
  }
}

/** Text as one line: line breaks and tabs from a paste become nothing and spaces, other control characters go. */
function clean(text: string): string {
  return printable(text.replace(/\r?\n/g, '').replace(/\t/g, ' '));
}

/** `~` and `~/…` as the home directory, as a shell would. */
export function expandHome(p: string, homedir = os.homedir()): string {
  if (p === '~') return homedir;
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) return path.join(homedir, p.slice(2));
  return p;
}

/** What Tab did: the new text, and the names to choose from when it's still not one of them. */
export interface Completion {
  value: string;
  matches: string[];
}

/**
 * Tab completion of the path at the end of `value`, as in a shell: as far
 * as every match agrees, with a `/` after a directory. Only directories,
 * and with `files`, the files `files` accepts. Hidden names only when the
 * name typed starts with a dot.
 */
export async function completePath(
  value: string,
  { cwd, homedir = os.homedir(), files }: { cwd: string; homedir?: string; files?: (name: string) => boolean },
): Promise<Completion> {
  if (value === '~') return { value: `~${path.sep}`, matches: [] };
  const typed = expandHome(value, homedir);
  const endsInSep = typed.endsWith('/') || typed.endsWith(path.sep);
  const dir = path.resolve(cwd, endsInSep ? typed : path.dirname(typed));
  const prefix = endsInSep ? '' : path.basename(typed);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { value, matches: [] };
  }
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix) || (entry.name.startsWith('.') && !prefix.startsWith('.'))) continue;
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) isDir = await fs.stat(path.join(dir, entry.name)).then((s) => s.isDirectory(), () => false);
    if (isDir) matches.push(entry.name + path.sep);
    else if (files?.(entry.name)) matches.push(entry.name);
  }
  matches.sort((a, b) => a.localeCompare(b));
  if (matches.length === 0) return { value, matches };
  const common = matches.reduce((a, b) => {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i += 1;
    return a.slice(0, i);
  });
  return { value: value.slice(0, value.length - prefix.length) + common, matches: matches.length > 1 ? matches : [] };
}
