import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readSettingsFile } from '../daemon';
import { errorMessage } from '../errors';
import { displayPath } from '../list-view';
import { statePaths } from '../paths';
import { changeSettings, knownSettings } from '../settings-file';
import { padEnd, truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import { DaemonSettings, DEFAULT_MAX_DOWNLOADS, DEFAULT_MAX_SEEDS } from '../torrent-manager';
import { ChoiceList, Dialog, DialogBody, focusMark, wrapText } from './dialog';
import { Key } from './keys';
import { completePath, expandHome, TextInput } from './text-input';

export interface SettingsDialogOptions {
  /** The state directory, with `config.json`. */
  home: string;
  /** Where torrents go when `config.json` doesn't say. */
  defaultDir: Promise<string | undefined>;
  homedir?: string;
  /** The settings the daemon runs with now; undefined if it can't say. */
  running(): Promise<DaemonSettings | undefined>;
  /** Stops the daemon and starts it again with what `config.json` says. */
  restart(): Promise<void>;
  /** The dialog has closed: what to say in the status line. */
  done(message: string): void;
  update(): void;
}

type TextKey = 'downloadDir' | 'uploadLimit' | 'maxActiveDownloads' | 'maxActiveSeeds' | 'port';
type SwitchKey = 'dht' | 'udp' | 'portMapping';
type Row = TextKey | SwitchKey | 'advanced' | 'save' | 'cancel';

const LABELS: Record<TextKey | SwitchKey, string> = {
  downloadDir: 'Save folder',
  uploadLimit: 'Upload limit, KiB/s',
  maxActiveDownloads: 'Downloads at once',
  maxActiveSeeds: 'Sharing at once',
  port: 'Port',
  dht: 'DHT: find people without a tracker',
  udp: 'UDP: needed for DHT and some trackers',
  portMapping: 'Ask the router to open the port',
};

/** Shown in a field that's empty, which means the usual value. */
const WHEN_EMPTY: Partial<Record<TextKey, string>> = { uploadLimit: 'no limit', maxActiveDownloads: String(DEFAULT_MAX_DOWNLOADS), maxActiveSeeds: String(DEFAULT_MAX_SEEDS), port: '6881' };

/** What a number means that isn't obvious, while its field is chosen. */
const HINTS: Partial<Record<Row, string>> = {
  downloadDir: 'For torrents you add from now on.',
  uploadLimit: 'For all torrents together. Empty: no limit. 0: no uploading.',
  maxActiveDownloads: 'The others wait their turn. 0: no limit.',
  maxActiveSeeds: 'Finished torrents shared at the same time. 0: no limit.',
  port: 'Where others connect to you. 0: any free port.',
};

/** What only a restart applies, by its name in `config.json` and among the running settings. */
const AFTER_RESTART: ReadonlyArray<[TextKey | SwitchKey, keyof DaemonSettings, string]> = [
  ['uploadLimit', 'uploadLimit', 'the upload limit'],
  ['port', 'port', 'the port'],
  ['dht', 'dht', 'DHT'],
  ['udp', 'udp', 'UDP'],
  ['portMapping', 'mapPort', 'the router setting'],
];

const TEXT_KEYS: readonly TextKey[] = ['downloadDir', 'uploadLimit', 'maxActiveDownloads', 'maxActiveSeeds', 'port'];
const isText = (row: Row): row is TextKey => (TEXT_KEYS as readonly string[]).includes(row);
const isSwitch = (row: Row): row is SwitchKey => row === 'dht' || row === 'udp' || row === 'portMapping';

/**
 * `,` in the dashboard: the settings people change, and the technical ones
 * under Advanced. Nothing is written before Save, and nothing at all while a
 * value is wrong. Only what was changed here is written to `config.json`.
 */
export class SettingsDialog implements Dialog {
  closed = false;
  private readonly text: Record<TextKey, TextInput> = {
    downloadDir: new TextInput(),
    uploadLimit: new TextInput(),
    maxActiveDownloads: new TextInput(),
    maxActiveSeeds: new TextInput(),
    port: new TextInput(),
  };
  private readonly on: Record<SwitchKey, boolean> = { dht: true, udp: true, portMapping: true };
  /** The values when it opened, to write only what changed. */
  private before: Record<string, string | boolean> | undefined;
  private focus: Row = 'downloadDir';
  private advanced = false;
  private errors: Partial<Record<Row, string>> = {};
  private note: { text: string; error: boolean } | undefined;
  private busy = false;
  /** `config.json` can't be used: why. It isn't written to then. */
  private unusable: string | undefined;
  /** After saving something that needs a restart: what, and the question. */
  private restart: { what: string; choices: ChoiceList } | undefined;

  constructor(private readonly options: SettingsDialogOptions) {
    void this.load();
  }

  private get homedir(): string {
    return this.options.homedir ?? os.homedir();
  }

  private async load(): Promise<void> {
    try {
      const raw = await readSettingsFile(this.options.home);
      const settings = knownSettings(raw, statePaths(this.options.home).config);
      const dir = settings.downloadDir ?? (await this.options.defaultDir.catch(() => undefined));
      this.text.downloadDir.value = dir === undefined ? '' : displayPath(dir, this.homedir);
      const shown = (key: TextKey): string => (raw[key] === undefined ? '' : String(raw[key]));
      for (const key of TEXT_KEYS) if (key !== 'downloadDir') this.text[key].value = shown(key);
      for (const key of ['dht', 'udp', 'portMapping'] as const) this.on[key] = raw[key] !== false;
      this.before = this.values();
    } catch (err) {
      this.unusable = printable(errorMessage(err));
    }
    this.options.update();
  }

  private values(): Record<string, string | boolean> {
    return { ...Object.fromEntries(TEXT_KEYS.map((key) => [key, this.text[key].value.trim()])), ...this.on };
  }

  private rows(): Row[] {
    return ['downloadDir', 'uploadLimit', 'maxActiveDownloads', 'maxActiveSeeds', 'advanced', ...(this.advanced ? (['port', 'dht', 'udp', 'portMapping'] as const) : []), 'save', 'cancel'];
  }

  handleKey(key: Key): void {
    if (key === 'escape' || key === 'ctrl-c') {
      this.closed = true;
      return;
    }
    if (this.busy) return;
    if (this.unusable !== undefined) {
      if (key === 'enter') this.closed = true;
      return;
    }
    if (!this.before) return;
    if (this.restart) {
      const chosen = this.restart.choices.handleKey(key);
      if (chosen === 0) void this.restartNow();
      else if (chosen === 1) this.close('Saved. Some of it applies after a restart: open the settings again to do that.');
      return;
    }
    const { focus } = this;
    switch (key) {
      case 'up':
        this.step(focus === 'cancel' ? -2 : -1);
        return;
      case 'shift-tab':
        this.step(-1);
        return;
      case 'down':
        this.step(1);
        return;
      case 'tab':
        void this.completeOrMove();
        return;
      case 'enter':
        if (focus === 'save') void this.save();
        else if (focus === 'cancel') this.closed = true;
        else if (isText(focus)) this.step(1);
        else this.toggle(focus);
        return;
      default:
        break;
    }
    if (isText(focus)) {
      if (!this.text[focus].handleKey(key)) return;
      delete this.errors[focus];
      this.note = undefined;
    } else if (key === 'left' || key === 'right') {
      if (focus === 'save' || focus === 'cancel') this.focus = key === 'left' ? 'save' : 'cancel';
    } else if (key === ' ') {
      if (focus === 'save') void this.save();
      else if (focus === 'cancel') this.closed = true;
      else this.toggle(focus);
    }
  }

  private toggle(row: Row): void {
    if (row === 'advanced') this.advanced = !this.advanced;
    // Without UDP these two are off whatever they say.
    else if (isSwitch(row) && (row === 'udp' || this.on.udp)) this.on[row] = !this.on[row];
  }

  private step(by: number): void {
    const rows = this.rows();
    this.focus = rows[Math.min(rows.length - 1, Math.max(0, rows.indexOf(this.focus) + by))] as Row;
  }

  /** Tab: completes the folder being typed, and otherwise goes on, from the last to the first. */
  private async completeOrMove(): Promise<void> {
    const { focus } = this;
    const field = this.text.downloadDir;
    const { value } = field;
    if (focus === 'downloadDir' && value.trim() !== '' && value.trim() !== this.before?.['downloadDir']) {
      const result = await completePath(value, { cwd: this.homedir, homedir: this.homedir });
      if (field.value !== value || this.focus !== focus) return; // typed on meanwhile
      this.note = result.matches.length > 0 ? { text: result.matches.map(printable).join('  '), error: false } : undefined;
      field.value = result.value;
      this.options.update();
      if (result.value !== value || result.matches.length > 0) return;
    }
    const rows = this.rows();
    this.focus = rows[(rows.indexOf(focus) + 1) % rows.length] as Row;
    this.options.update();
  }

  /** What changed, as `config.json` has it, noting what's wrong next to its field. */
  private async changes(): Promise<Record<string, unknown>> {
    const { before } = this;
    const values = this.values();
    const changed: Record<string, unknown> = {};
    this.errors = {};
    for (const key of Object.keys(values)) {
      const value = values[key];
      if (value === before?.[key]) continue;
      if (typeof value === 'boolean') changed[key] = value;
      else if (value === '') changed[key] = undefined;
      else if (key === 'downloadDir') {
        const dir = expandHome(value as string, this.homedir);
        const stat = await fs.stat(dir).catch(() => undefined);
        if (!path.isAbsolute(dir)) this.errors.downloadDir = 'Type the whole path, starting with ~ or /.';
        else if (stat && !stat.isDirectory()) this.errors.downloadDir = "That's a file, not a folder.";
        else changed[key] = path.resolve(dir);
      } else {
        const n = Number(value);
        const max = key === 'port' ? 65535 : Number.MAX_SAFE_INTEGER;
        if (/^\d+$/.test(value as string) && n <= max) changed[key] = n;
        else this.errors[key as TextKey] = key === 'port' ? 'Type a number from 0 to 65535.' : 'Type a whole number, such as 5.';
      }
    }
    return changed;
  }

  private async save(): Promise<void> {
    this.busy = true;
    this.note = undefined;
    try {
      const changed = await this.changes();
      const wrong = (Object.keys(this.errors) as Row[])[0];
      if (wrong !== undefined) {
        if (this.errors.port !== undefined) this.advanced = true;
        this.focus = wrong;
        return;
      }
      const keys = Object.keys(changed);
      if (keys.length > 0) {
        await changeSettings(this.options.home, changed);
        this.before = this.values();
      }
      // Also when nothing changed now: an earlier change may still be waiting.
      const waiting = keys.length === 0 || AFTER_RESTART.some(([key]) => keys.includes(key)) ? await this.waiting() : [];
      if (this.closed) {
        if (keys.length > 0) this.options.done('Saved.'); // Esc meanwhile
        return;
      }
      if (waiting.length > 0) {
        this.restart = { what: waiting.join(', ').replace(/, ([^,]*)$/, ' and $1'), choices: new ChoiceList(2) };
      } else {
        this.close(keys.length === 0 ? 'No settings were changed.' : keys.includes('downloadDir') ? `Saved. New torrents go to ${this.text.downloadDir.value.trim() || 'the usual folder'}.` : 'Saved.');
      }
    } catch (err) {
      this.note = { text: `Not saved: ${printable(errorMessage(err))}`, error: true };
    } finally {
      this.busy = false;
      this.options.update();
    }
  }

  /** What the daemon doesn't use yet of what `config.json` says. */
  private async waiting(): Promise<string[]> {
    const running = await this.options.running().catch(() => undefined);
    if (!running) return [];
    const saved = knownSettings(await readSettingsFile(this.options.home));
    return AFTER_RESTART.filter(([, key]) => saved[key] !== running[key]).map(([, , name]) => name);
  }

  private async restartNow(): Promise<void> {
    this.busy = true;
    try {
      await this.options.restart();
      this.close('Restarted with the new settings. Your torrents carry on.');
    } catch (err) {
      const text = `Could not restart: ${printable(errorMessage(err))}`;
      if (this.closed) this.options.done(text);
      this.note = { text, error: true };
      this.restart = undefined;
    } finally {
      this.busy = false;
      this.options.update();
    }
  }

  private close(message: string): void {
    this.closed = true;
    this.options.done(message);
  }

  render(width: number, height: number, theme: Theme): DialogBody {
    const title = 'Settings';
    const cut = (lines: string[]): string[] => lines.map((line) => truncate(line, width));
    if (this.unusable !== undefined) {
      const lines = [...wrapText(this.unusable, width, 6).map((line) => theme.error(line)), '', ...wrapText('Correct the file, or move it away to start again. Nothing was changed.', width), '', theme.dim('enter ok')];
      return { title, lines: cut(lines) };
    }
    if (!this.before) return { title, lines: [theme.dim('Loading…')] };
    if (this.restart) {
      const lines = [
        ...wrapText(`Saved. A restart is needed for ${this.restart.what}.`, width),
        ...wrapText('Your torrents stop for a moment, then carry on.', width).map((line) => theme.dim(line)),
        '',
        ...this.restart.choices.render(['Restart now', 'Later'], theme),
        '',
        theme.dim(this.busy ? 'Restarting…' : '↑↓ choose · enter ok'),
      ];
      return { title, lines: cut(lines) };
    }

    const lines: string[] = [];
    let cursor: { row: number; col: number } | undefined;
    let focused = 0;
    const labelWidth = Math.min(21, Math.floor(width / 2));
    const mark = (row: Row): string => focusMark(this.focus === row, theme);
    for (const row of this.rows()) {
      if (row === 'cancel') continue; // with Save, on one line
      if (row === 'save') lines.push('');
      if (this.focus === row || (row === 'save' && this.focus === 'cancel')) focused = lines.length;
      if (isText(row)) {
        const before = mark(row) + theme.label(padEnd(LABELS[row], labelWidth));
        const input = this.text[row];
        const at = visibleWidth(before);
        const { text, cursor: col } = input.render(Math.max(1, width - at));
        const empty = WHEN_EMPTY[row];
        if (this.focus === row && !this.busy) cursor = { row: lines.length, col: at + col };
        lines.push(before + (input.value === '' && empty !== undefined ? ` ${theme.dim(empty)}` : text));
        const error = this.errors[row];
        if (error !== undefined) lines.push(...wrapText(error, Math.max(1, width - 3)).map((line) => `   ${theme.error(line)}`));
      } else if (isSwitch(row)) {
        const off = row !== 'udp' && !this.on.udp;
        lines.push(`${mark(row)}[${this.on[row] && !off ? 'x' : ' '}] ${LABELS[row]}${off ? theme.dim(' (needs UDP)') : ''}`);
      } else if (row === 'advanced') {
        lines.push(`${mark(row)}${this.advanced ? '-' : '+'} Advanced`);
      } else {
        lines.push(`${mark('save')}[ Save ]   ${mark('cancel')}[ Cancel ]`);
      }
    }
    const hint = this.busy ? 'Saving…' : HINTS[this.focus];
    const about = this.note ? wrapText(this.note.text, width).map((line) => (this.note?.error ? theme.error(line) : theme.dim(line))) : hint !== undefined ? wrapText(hint, width).map((line) => theme.dim(line)) : [''];
    const keys = isText(this.focus) ? 'type to change' : isSwitch(this.focus) ? 'enter on/off' : this.focus === 'advanced' ? `enter ${this.advanced ? 'hide' : 'show'}` : 'enter ok · ←→ choose';
    const foot = ['', ...about, theme.dim(`${keys} · ↑↓ move · esc cancel`)];
    // In a small terminal: the part with the focus, and what's said about it if there's room.
    const room = Math.max(1, lines.length + foot.length <= height ? lines.length : height - (height > 6 ? about.length + 1 : 0));
    const first = Math.max(0, Math.min(focused - Math.floor(room / 2), lines.length - room));
    const shown = lines.slice(first, first + room);
    if (lines.length + foot.length <= height) shown.push(...foot);
    else if (height > 6) shown.push(...foot.slice(1));
    if (cursor) cursor = { ...cursor, row: cursor.row - first };
    return { title, lines: cut(shown), ...(cursor && { cursor }) };
  }
}
