import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { displayPath } from '../list-view';
import { isMagnetLink } from '../magnet';
import { truncate } from '../text-width';
import { printable, Theme } from '../theme';
import { checkSource } from '../torrent-actions';
import { Dialog, DialogBody, focusMark, wrapText } from './dialog';
import { Key } from './keys';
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

/** The torrent files Tab offers, besides directories. */
const isTorrentFile = (name: string): boolean => name.toLowerCase().endsWith('.torrent');

/**
 * `a` in the dashboard: a `.torrent` path or a magnet link, where to save it,
 * and whether to seed when done. Enter adds it; a mistake (no such file, not
 * a torrent, already in the library) shows here, and the dialog stays open
 * to fix it. Checks and messages are `add`'s (`checkSource`, `addTorrent`).
 */
export class AddDialog implements Dialog {
  closed = false;
  private readonly source: TextInput;
  private readonly saveIn = new TextInput();
  private seed = false;
  private focus = SOURCE;
  /** An error, or the names Tab found, under the fields. */
  private note: { text: string; error: boolean } | undefined;
  private busy = false;
  /** The default save folder, once known. */
  private readonly defaultDir: Promise<string | undefined>;

  constructor(private readonly options: AddDialogOptions) {
    this.source = new TextInput(options.source);
    // Open at once, so that no key typed meanwhile goes to the list behind, and fill it in.
    this.defaultDir = Promise.resolve(options.outputDir).catch(() => undefined);
    void this.defaultDir.then((dir) => {
      if (dir === undefined || this.saveIn.value !== '') return;
      this.saveIn.value = displayPath(dir, this.homedir);
      options.update();
    });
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
    const field = this.focus === SOURCE ? this.source : this.focus === SAVE_IN ? this.saveIn : undefined;
    switch (key) {
      case 'enter':
        void this.submit();
        return;
      case 'up':
      case 'shift-tab':
        this.focus = Math.max(SOURCE, this.focus - 1);
        return;
      case 'down':
        this.focus = Math.min(SEED, this.focus + 1);
        return;
      case 'tab':
        if (field) void this.complete(field);
        else this.focus = SOURCE;
        return;
      default:
        break;
    }
    if (field) {
      if (field.handleKey(key)) this.note = undefined;
    } else if (key === ' ' || key === 'x') {
      this.seed = !this.seed;
    }
  }

  private async complete(field: TextInput): Promise<void> {
    const value = field.value;
    if (field === this.source && isMagnetLink(value.trim())) return;
    const { cwd } = this.options;
    const result = await completePath(value, { cwd, homedir: this.homedir, ...(field === this.source && { files: isTorrentFile }) });
    if (field.value !== value) return; // typed on meanwhile
    field.value = result.value;
    if (result.matches.length > 0) this.note = { text: result.matches.map(printable).join('  '), error: false };
    else if (result.value === value) this.note = { text: 'Nothing to complete here.', error: false };
    else this.note = undefined;
    this.options.update();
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
    const field = (label: string, input: TextInput, focus: number, placeholder: string): void => {
      lines.push(theme.label(label));
      const { text, cursor: at } = input.render(Math.max(1, width - 2));
      const shown = input.value === '' && placeholder !== '' ? ` ${theme.dim(truncate(placeholder, Math.max(0, width - 3)))}` : text;
      if (this.focus === focus && !this.busy) cursor = { row: lines.length, col: 2 + at };
      lines.push(focusMark(this.focus === focus, theme) + shown);
      lines.push('');
    };
    field('Torrent file or magnet link', this.source, SOURCE, 'Paste a magnet link, or type a path (Tab completes it)');
    field('Save in', this.saveIn, SAVE_IN, '');
    lines.push(`${focusMark(this.focus === SEED, theme)}[${this.seed ? 'x' : ' '}] Keep sharing with others after it finishes`);
    lines.push('');
    const note = this.note;
    if (note === undefined) lines.push('');
    else lines.push(...wrapText(note.text, width).map((line) => (note.error ? theme.error(line) : theme.dim(line))));
    lines.push('');
    const keys = this.focus === SEED ? 'enter add · space on/off · ↑↓ move · esc cancel' : 'enter add · tab complete · ↑↓ move · esc cancel';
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
