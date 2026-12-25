import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { displayPath } from '../list-view';
import { formatSize } from '../format';
import { isMagnetLink, parseMagnetLink } from '../magnet';
import { truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import { parseTorrentFile } from '../torrent';
import { checkSource } from '../torrent-actions';
import { Dialog, DialogBody, focusMark, wrapText } from './dialog';
import { Key } from './keys';
import { truncatePath } from './show-tabs';
import { completePath, expandHome, TextInput } from './text-input';
import { errorWords } from '../wording';

export interface AddDialogOptions {
  /** Where relative paths start: the dashboard's own directory, as for `add`. */
  cwd: string;
  /** Already known, as when a link was pasted on the list. */
  source?: string;
  /** Where torrents are saved when the user doesn't say: filled in when known, unless the user typed one first. */
  outputDir: string | Promise<string>;
  homedir?: string;
  /** Adds it. `existed` keeps the dialog open, saying so in `message`. */
  add(request: { source: string; outputDir: string; seed: boolean }): Promise<{ existed: boolean; message: string }>;
  /** The dialog has closed: what to say in the status line. */
  done(message: string): void;
  /** Something changed while waiting: draw again. */
  update(): void;
}

const SOURCE = 0;
const SAVE_IN = 1;
const SEED = 2;
const ADD = 3;
const CANCEL = 4;

/** Torrent files are far smaller; anything larger isn't read just to show its name. */
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;

/** The torrent files Tab offers, besides directories. */
const isTorrentFile = (name: string): boolean => name.toLowerCase().endsWith('.torrent');

/**
 * `a` in the dashboard: a `.torrent` path or a magnet link, and below it what
 * it holds as soon as that can be read. Where to save it is shown as text, to
 * change with Enter or by typing. Enter in the first field adds it, as the
 * Add button does; a mistake (no such file, not a torrent, already in the
 * library) shows here, and the dialog stays open to fix it. Checks and
 * messages are `add`'s (`checkSource`, `addTorrent`).
 */
export class AddDialog implements Dialog {
  closed = false;
  private readonly source: TextInput;
  private readonly saveIn = new TextInput();
  private seed = false;
  private focus = SOURCE;
  /** Whether the save folder is a text field now, rather than text. */
  private editing = false;
  /** The name and size of what the first field names, once read; `looks` tells a late answer from the last one. */
  private found: { name: string; about: string } | undefined;
  private looks = 0;
  /** An error, or the names Tab found, under the fields. */
  private note: { text: string; error: boolean } | undefined;
  private busy = false;
  /** The default save folder, once known. */
  private readonly defaultDir: Promise<string | undefined>;
  private defaultText = '';

  constructor(private readonly options: AddDialogOptions) {
    this.source = new TextInput(options.source);
    // Open at once, so that no key typed meanwhile goes to the list behind, and fill it in.
    this.defaultDir = Promise.resolve(options.outputDir).catch(() => undefined);
    void this.defaultDir.then((dir) => {
      if (dir === undefined) return;
      this.defaultText = displayPath(dir, this.homedir);
      if (this.editing || this.saveIn.value !== '') return;
      this.saveIn.value = this.defaultText;
      options.update();
    });
    this.look();
  }

  private get homedir(): string {
    return this.options.homedir ?? os.homedir();
  }

  handleKey(key: Key): void {
    if (key === 'escape' || key === 'ctrl-c') {
      this.closed = true;
      return;
    }
    if (this.busy) return;
    switch (key) {
      case 'enter':
        this.press();
        return;
      case 'up':
      case 'shift-tab':
        // Up from either button leaves them; Shift+Tab goes through them.
        this.moveTo(key === 'up' && this.focus === CANCEL ? SEED : this.focus - 1);
        return;
      case 'down':
        this.moveTo(this.focus + 1);
        return;
      case 'tab':
        void this.completeOrMove();
        return;
      default:
        break;
    }
    if (this.focus === SOURCE) {
      const before = this.source.value;
      if (this.source.handleKey(key)) this.note = undefined;
      if (this.source.value !== before) this.look();
    } else if (this.focus === SAVE_IN) {
      // Typing changes it at once; a space alone is more likely meant as a button press.
      if (!this.editing && key === ' ') this.editing = true;
      else if (this.saveIn.handleKey(key)) {
        this.editing = true;
        this.note = undefined;
      }
    } else if (this.focus === SEED) {
      if (key === ' ' || key === 'x') this.seed = !this.seed;
    } else if (key === 'left' || key === 'right') {
      this.moveTo(key === 'left' ? ADD : CANCEL);
    } else if (key === ' ') {
      this.press();
    }
  }

  /** Enter, on whatever has the focus. */
  private press(): void {
    if (this.focus === SEED) this.seed = !this.seed;
    else if (this.focus === CANCEL) this.closed = true;
    else if (this.focus !== SAVE_IN) void this.submit();
    else if (this.editing) this.moveTo(ADD);
    else this.editing = true;
  }

  private moveTo(focus: number): void {
    this.focus = Math.min(CANCEL, Math.max(SOURCE, focus));
    this.editing = false;
    if (this.saveIn.value.trim() === '') this.saveIn.value = this.defaultText;
  }

  /** Tab: completes a path being typed, and otherwise goes to the next field or button, and from the last to the first. */
  private async completeOrMove(): Promise<void> {
    const { focus } = this;
    const next = (): void => this.moveTo((focus + 1) % (CANCEL + 1));
    const field = focus === SOURCE ? this.source : focus === SAVE_IN && this.editing ? this.saveIn : undefined;
    const value = field?.value ?? '';
    if (!field || value.trim() === '' || (focus === SOURCE && isMagnetLink(value.trim()))) {
      next();
      return;
    }
    const { cwd } = this.options;
    const result = await completePath(value, { cwd, homedir: this.homedir, ...(focus === SOURCE && { files: isTorrentFile }) });
    if (field.value !== value || this.focus !== focus || this.busy) return; // typed on meanwhile
    this.note = result.matches.length > 0 ? { text: result.matches.map(printable).join('  '), error: false } : undefined;
    if (result.value !== value) {
      field.value = result.value;
      if (focus === SOURCE) this.look();
    } else if (result.matches.length === 0) {
      next();
    }
    this.options.update();
  }

  /** Reads what the first field names, to show it. Says nothing of mistakes: it may be half typed. */
  private look(): void {
    const look = (this.looks += 1);
    this.found = undefined;
    const typed = this.source.value.trim();
    if (typed === '') return;
    if (isMagnetLink(typed)) {
      try {
        this.found = { name: parseMagnetLink(typed).displayName ?? 'Magnet link', about: 'its size shows once it starts' };
      } catch {
        // Adding it says what's wrong.
      }
      return;
    }
    void this.describe(typed).then(
      (found) => {
        if (this.looks !== look) return;
        this.found = found;
        this.options.update();
      },
      () => undefined,
    );
  }

  private async describe(typed: string): Promise<{ name: string; about: string } | undefined> {
    const { cwd } = this.options;
    const file = path.resolve(cwd, await droppedPath(typed, cwd, this.homedir));
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) return undefined;
    const { name, length, files } = await parseTorrentFile(file);
    return { name, about: `${formatSize(length)}${files.length > 1 ? ` in ${files.length} files` : ''}` };
  }

  private async submit(): Promise<void> {
    const { cwd } = this.options;
    const typed = this.source.value.trim();
    if (typed === '') {
      this.focus = SOURCE;
      this.note = { text: 'Type the path of a .torrent file, or paste a magnet link.', error: true };
      return;
    }
    // Typed faster than the default folder was read: that one.
    const where = this.saveIn.value.trim() === '' ? ((await this.defaultDir) ?? '') : expandHome(this.saveIn.value.trim(), this.homedir);
    if (where === '') {
      this.focus = SAVE_IN;
      this.editing = true;
      this.note = { text: 'Say where to save it.', error: true };
      return;
    }
    this.busy = true;
    this.note = { text: 'Adding…', error: false };
    try {
      const source = await checkSource(isMagnetLink(typed) ? typed : await droppedPath(typed, cwd, this.homedir), cwd);
      const { existed, message } = await this.options.add({ source, outputDir: path.resolve(cwd, where), seed: this.seed });
      if (existed && !this.closed) {
        this.note = { text: message, error: true };
      } else {
        this.closed = true;
        this.options.done(message);
      }
    } catch (err) {
      const text = printable(errorWords(err).text);
      if (this.closed) this.options.done(text); // Esc while it was being added
      else this.note = { text, error: true };
    } finally {
      this.busy = false;
      this.options.update();
    }
  }

  render(width: number, _height: number, theme: Theme): DialogBody {
    const lines: string[] = [];
    let cursor: { row: number; col: number } | undefined;
    /** A text field after `before`, with the cursor when it's `active`. */
    const input = (field: TextInput, before: string, active: boolean): void => {
      const at = visibleWidth(before);
      const { text, cursor: col } = field.render(Math.max(1, width - at));
      if (active && !this.busy) cursor = { row: lines.length, col: at + col };
      lines.push(before + text);
    };
    const mark = (focus: number): string => focusMark(this.focus === focus, theme);
    lines.push(theme.label('Torrent file or magnet link'));
    if (this.source.value === '') {
      if (this.focus === SOURCE && !this.busy) cursor = { row: lines.length, col: 3 };
      lines.push(`${mark(SOURCE)} ${theme.dim('Paste a magnet link, or type a path (Tab completes it)')}`);
    } else {
      input(this.source, mark(SOURCE), this.focus === SOURCE);
    }
    const { found } = this;
    if (found) {
      const about = ` · ${found.about}`;
      lines.push(`   ${theme.good(theme.symbols.finished)} ${truncate(printable(found.name), Math.max(8, width - 5 - visibleWidth(about)))}${theme.dim(about)}`);
    } else {
      lines.push('');
    }
    lines.push('');
    const saveIn = `${mark(SAVE_IN)}${theme.label('Save in')} `;
    if (this.editing) {
      input(this.saveIn, saveIn, true);
    } else {
      const change = this.focus === SAVE_IN ? '  enter: change' : '';
      lines.push(`${saveIn} ${truncatePath(printable(this.saveIn.value), Math.max(1, width - 11 - change.length))}${theme.dim(change)}`);
    }
    lines.push(`${mark(SEED)}[${this.seed ? 'x' : ' '}] Keep sharing with others after it finishes`);
    lines.push('');
    lines.push(`${mark(ADD)}[ Add ]   ${mark(CANCEL)}[ Cancel ]`);
    lines.push('');
    const note = this.note;
    if (note === undefined) lines.push('');
    else lines.push(...wrapText(note.text, width).map((line) => (note.error ? theme.error(line) : theme.dim(line))));
    lines.push('');
    const does = [`enter add · tab ${this.source.value === '' || isMagnetLink(this.source.value.trim()) ? 'next' : 'complete'}`, this.editing ? 'enter done · tab complete' : 'enter change', 'enter on/off', 'enter add · ←→ choose', 'enter cancel · ←→ choose'][this.focus];
    const keys = `${does} · ↑↓ move · esc cancel`;
    lines.push(theme.dim(keys));
    return { title: 'Add a torrent', lines: lines.map((line) => truncate(line, width)), ...(cursor && { cursor }) };
  }
}

/**
 * The file a path names, also when it was dropped into the terminal, which
 * quotes it (`'My File.torrent'`) or escapes its spaces (`My\ File.torrent`),
 * and with `~` expanded. As typed when no such file exists, so that the error
 * names what the user gave.
 */
async function droppedPath(typed: string, cwd: string, homedir: string): Promise<string> {
  const unquoted = /^(['"]).*\1$/s.test(typed) ? typed.slice(1, -1) : typed.replace(/\\(.)/g, '$1');
  for (const candidate of [typed, unquoted]) {
    const file = path.resolve(cwd, expandHome(candidate, homedir));
    if (await fs.stat(file).then(() => true, () => false)) return file;
  }
  return expandHome(typed, homedir);
}
