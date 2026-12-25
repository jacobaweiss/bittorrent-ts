/** The dashboard's actions and dialogs (Story 43): keys, the text field, Tab completion, the dialogs and the overlay. */
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { DaemonInfo } from '../src/daemon';
import { TorrentSummary } from '../src/summary';
import { stripColor, visibleWidth } from '../src/text-width';
import { createTheme, PLAIN_THEME } from '../src/theme';
import { AddDialog, AddDialogOptions } from '../src/tui/add-dialog';
import { DashboardApp } from '../src/tui/dashboard-app';
import { Dialog, overlay } from '../src/tui/dialog';
import { KeyReader, pasted } from '../src/tui/keys';
import { ListView } from '../src/tui/list-view';
import { folderOpener, openFolder } from '../src/tui/open-folder';
import { RemoveDialog, RemoveDialogOptions } from '../src/tui/remove-dialog';
import { completePath, expandHome, TextInput } from '../src/tui/text-input';
import { makeTorrentFile } from './helpers/swarm';

const hash = (n: number): string => n.toString(16).padStart(40, '0');
const MAGNET_2K = `magnet:?xt=urn:btih:${'ab'.repeat(20)}&dn=big&tr=${encodeURIComponent('http://tracker.example.org:6969/announce?key=')}`.padEnd(2048, 'z');

function summary(number: number, overrides: Partial<TorrentSummary> = {}): TorrentSummary {
  return {
    number,
    infoHash: hash(number),
    name: `torrent-${number}.iso`,
    state: 'downloading',
    desired: 'running',
    seed: false,
    source: 'torrent',
    size: 1000,
    doneBytes: 100,
    downloadSpeed: 0,
    uploadSpeed: 0,
    downloadedBytes: 100,
    uploadedBytes: 0,
    activeSeconds: 60,
    outputDir: '/home/me/Downloads',
    addedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

/** Types `text` into `target` one key at a time. */
function type(target: { handleKey(key: string): unknown }, text: string): void {
  for (const char of text) target.handleKey(char);
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-actions-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('keys', () => {
  it('reads a bracketed paste as one key, also split over chunks, with its line breaks kept out of Enter', () => {
    const reader = new KeyReader();
    expect(reader.read('a\x1b[200~line one\nline')).toEqual(['a']);
    expect(reader.read(' two\x1b[20')).toEqual([]); // the end marker, split
    const keys = reader.read('1~b\r');
    expect(keys.map((k) => pasted(k) ?? k)).toEqual(['line one\nline two', 'b', 'enter']);
    expect(pasted('a')).toBeUndefined();
    expect(reader.read('\x01\x05\x0b\x17\x15')).toEqual(['ctrl-a', 'ctrl-e', 'ctrl-k', 'ctrl-w', 'ctrl-u']);
  });

  it('gets a 2 KiB paste through a pseudo-terminal 1 KiB at a time', () => {
    const reader = new KeyReader();
    const data = `\x1b[200~${MAGNET_2K}\x1b[201~`;
    const keys = [...reader.read(data.slice(0, 1024)), ...reader.read(data.slice(1024, 2048)), ...reader.read(data.slice(2048))];
    expect(keys).toHaveLength(1);
    expect(pasted(keys[0] as string)).toBe(MAGNET_2K);
  });
});

describe('the text field', () => {
  it('moves the cursor, deletes, and clears before or after the cursor', () => {
    const input = new TextInput();
    type(input, 'hello world');
    input.handleKey('left');
    input.handleKey('left');
    input.handleKey('backspace');
    expect(input.value).toBe('hello wold');
    input.handleKey('home');
    input.handleKey('delete');
    expect(input.value).toBe('ello wold');
    input.handleKey('end');
    input.handleKey('ctrl-w');
    expect(input.value).toBe('ello ');
    type(input, 'x');
    input.handleKey('ctrl-a');
    input.handleKey('right');
    input.handleKey('ctrl-k');
    expect(input.value).toBe('e');
    type(input, '日本');
    input.handleKey('left');
    input.handleKey('ctrl-u');
    expect(input.value).toBe('本');
    expect(input.handleKey('enter')).toBe(false);
    expect(input.handleKey('tab')).toBe(false);
  });

  it('pastes at the cursor without line breaks or control characters', () => {
    const input = new TextInput('ab');
    input.handleKey('left');
    input.handleKey('paste:1\r\n2\x1b[31m3\t4');
    expect(input.value).toBe('a12[31m3 4b');
  });

  it('scrolls sideways to keep the cursor in view, in exactly its width, wide characters too', () => {
    const input = new TextInput();
    input.handleKey(`paste:${MAGNET_2K}`);
    let shown = input.render(30);
    expect(visibleWidth(shown.text)).toBe(30);
    expect(shown.text.startsWith('…')).toBe(true);
    expect(shown.text.endsWith(' ')).toBe(true);
    expect(shown.cursor).toBe(28); // after the last character, inside the field
    input.handleKey('home');
    shown = input.render(30);
    expect(shown.text).toBe(` ${MAGNET_2K.slice(0, 28)}…`);
    expect(shown.cursor).toBe(1);

    const wide = new TextInput('日本語のファイル名'.repeat(4));
    for (const width of [5, 6, 7, 20]) {
      for (let i = 0; i < 40; i += 1) {
        const { text, cursor } = wide.render(width);
        expect(visibleWidth(text)).toBe(width);
        expect(cursor).toBeGreaterThanOrEqual(1);
        expect(cursor).toBeLessThan(width);
        wide.handleKey(i < 20 ? 'left' : 'right');
      }
    }
  });
});

describe('Tab completion', () => {
  beforeEach(async () => {
    await fs.mkdir(path.join(dir, 'movies'));
    await fs.mkdir(path.join(dir, 'music'));
    await fs.mkdir(path.join(dir, '.hidden'));
    await fs.writeFile(path.join(dir, 'ubuntu.torrent'), '');
    await fs.writeFile(path.join(dir, 'ubuntu.txt'), '');
    await fs.symlink(path.join(dir, 'movies'), path.join(dir, 'linked'));
  });
  const torrents = (name: string) => name.endsWith('.torrent');

  it('completes as far as the matches agree, with a slash after a directory', async () => {
    expect(await completePath('m', { cwd: dir })).toEqual({ value: 'm', matches: ['movies/', 'music/'] });
    expect(await completePath('mo', { cwd: dir })).toEqual({ value: 'movies/', matches: [] });
    expect(await completePath('li', { cwd: dir })).toEqual({ value: 'linked/', matches: [] }); // a symlink to a directory
    expect(await completePath('ub', { cwd: dir, files: torrents })).toEqual({ value: 'ubuntu.torrent', matches: [] });
    expect(await completePath('ub', { cwd: dir })).toEqual({ value: 'ub', matches: [] }); // directories only
    expect(await completePath(`${dir}/.h`, { cwd: '/' })).toEqual({ value: `${dir}/.hidden/`, matches: [] });
    expect((await completePath(`${dir}/`, { cwd: '/' })).matches).not.toContain('.hidden/');
    expect(await completePath('nowhere/x', { cwd: dir })).toEqual({ value: 'nowhere/x', matches: [] });
  });

  it('expands ~ to look, and keeps it in the text', async () => {
    expect(expandHome('~/a', '/home/me')).toBe(path.join('/home/me', 'a'));
    expect(expandHome('~', '/home/me')).toBe('/home/me');
    expect(expandHome('a~/b', '/home/me')).toBe('a~/b');
    expect(await completePath('~', { cwd: '/', homedir: dir })).toEqual({ value: '~/', matches: [] });
    expect(await completePath('~/mov', { cwd: '/', homedir: dir })).toEqual({ value: '~/movies/', matches: [] });
  });
});

/** A dialog's frame in a `width`×`height` terminal, as plain text. */
function frame(dialog: Dialog, width = 80, height = 24, screen: string[] = []) {
  const { lines, cursor } = overlay(screen, dialog, width, height, PLAIN_THEME);
  return { lines: lines.map(stripColor), cursor, text: lines.map(stripColor).join('\n') };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('the add dialog', () => {
  function dialog(overrides: Partial<AddDialogOptions> = {}) {
    const added: Array<{ source: string; outputDir: string; seed: boolean }> = [];
    const said: string[] = [];
    const add = new AddDialog({
      cwd: dir,
      outputDir: path.join(os.homedir(), 'Downloads'),
      add: async (request) => {
        added.push(request);
        return { existed: false, message: `Added ${path.basename(request.source)}` };
      },
      done: (message) => said.push(message),
      update: () => {},
      ...overrides,
    });
    return { add, added, said };
  }

  it('adds a magnet link with the save folder filled in, and closes', async () => {
    const { add, added, said } = dialog();
    await flush(); // the save folder
    let shown = frame(add);
    expect(shown.text).toMatch(/Add a torrent[\s\S]*Torrent file or magnet link[^\n]*\n[^\n]*❯ {2}Paste a magnet link, or type a path \(Tab completes it\)[\s\S]*Save in {2}~\/Downloads[\s\S]*\[ \] Keep sharing with others after it finishes[\s\S]*\[ Add \] {5}\[ Cancel \][\s\S]*enter add · tab next · ↑↓ move · esc cancel/);
    expect(shown.cursor).toBeDefined();
    expect(shown.lines[shown.cursor!.row]).toContain('Paste a magnet link');
    add.handleKey(`paste:magnet:?xt=urn:btih:${'ab'.repeat(20)}\n`);
    add.handleKey('down');
    add.handleKey('down');
    add.handleKey(' ');
    shown = frame(add);
    expect(shown.text).toContain('[x] Keep sharing');
    expect(shown.cursor).toBeUndefined(); // on the checkbox
    add.handleKey('down');
    add.handleKey('enter'); // on Add
    await flush();
    expect(added).toEqual([{ source: `magnet:?xt=urn:btih:${'ab'.repeat(20)}`, outputDir: path.join(os.homedir(), 'Downloads'), seed: true }]);
    expect(add.closed).toBe(true);
    expect(said).toEqual([`Added magnet:?xt=urn:btih:${'ab'.repeat(20)}`]);
  });

  it('shows mistakes in the dialog, and stays open to fix them', async () => {
    await fs.writeFile(path.join(dir, 'junk.torrent'), 'not a torrent');
    const { add, added } = dialog({ add: async () => ({ existed: true, message: 'Already in your list: #1 a.bin' }) });
    await flush(); // the save folder
    add.handleKey('enter');
    expect(frame(add).text).toContain('Type the path of a .torrent file, or paste a magnet link.');

    type(add, 'missing.torrent');
    add.handleKey('enter');
    await flush();
    expect(frame(add).text.replace(/ *│\n │ /g, ' ')).toContain("The .torrent file can't be opened. Check its name and folder.");
    expect(add.closed).toBe(false);

    add.handleKey('ctrl-u');
    type(add, 'junk.torrent');
    add.handleKey('enter');
    await flush();
    expect(frame(add).text.replace(/ *│\n │ /g, ' ')).toContain("This torrent is damaged, or of a kind this app can't use.");

    add.handleKey('ctrl-u');
    add.handleKey(`paste:magnet:?xt=urn:btih:${'ab'.repeat(20)}`);
    add.handleKey('enter');
    await flush();
    expect(frame(add).text).toContain('Already in your list: #1 a.bin');
    expect(add.closed).toBe(false);
    expect(added).toEqual([]);

    add.handleKey('escape');
    expect(add.closed).toBe(true);
  });

  it('takes a dropped file with escaped spaces or quotes, a ~ path, and completes paths with Tab', async () => {
    const { file } = makeTorrentFile(Buffer.alloc(100), 16384, 'http://127.0.0.1:1/announce', 'x.bin');
    await fs.mkdir(path.join(dir, 'My Torrents'));
    const real = path.join(dir, 'My Torrents', 'a file.torrent');
    await fs.writeFile(real, file);
    const sources: string[] = [];
    const { add } = dialog({
      add: async (request) => {
        sources.push(request.source);
        return { existed: true, message: 'again' }; // stays open
      },
    });
    await flush(); // the save folder
    for (const text of [`'${real}'`, real.replace(/ /g, '\\ '), `"${real}"`]) {
      add.handleKey('ctrl-u');
      add.handleKey(`paste:${text}`);
      add.handleKey('enter');
      await flush();
    }
    expect(sources).toEqual([real, real, real]);

    add.handleKey('ctrl-u');
    type(add, 'My');
    add.handleKey('tab');
    await flush();
    add.handleKey('tab'); // into the folder: one torrent there
    await flush();
    expect(frame(add).text).toContain('My Torrents/a file.torrent');

    add.handleKey('down'); // the save folder: directories only
    add.handleKey('ctrl-u');
    type(add, `${dir}/My`);
    add.handleKey('tab');
    await flush();
    expect(frame(add, 200).text).toMatch(/❯ Save in …[^\n]*\/My Torrents\/ /); // scrolled to show the end
  });

  it('shows what a link or a file holds before it is added, and nothing for a mistake', async () => {
    const { file } = makeTorrentFile(Buffer.alloc(5000), 16384, 'http://127.0.0.1:1/announce', 'evil\x1b[2J.bin');
    await fs.writeFile(path.join(dir, 'a.torrent'), file);
    const { add } = dialog({ source: path.join(dir, 'a.torrent') }); // as when dropped on the list
    await flush();
    expect(frame(add).text).toMatch(/✓ evil[^\n\x1b]*\.bin · 5\.0 KB/);
    type(add, 'x'); // no such file
    await flush();
    expect(frame(add).text).not.toContain('✓');
    add.handleKey('ctrl-u');
    add.handleKey(`paste:magnet:?xt=urn:btih:${'ab'.repeat(20)}&dn=Ubuntu`);
    expect(frame(add).text).toContain('✓ Ubuntu · its size shows once it starts');
    add.handleKey('ctrl-u');
    add.handleKey('paste:magnet:?dn=broken');
    expect(frame(add).text).not.toContain('✓');
    add.handleKey('ctrl-u');
    add.handleKey(`paste:${dir}`); // a folder
    await flush();
    expect(frame(add).text).not.toContain('✓');
  });

  it('goes through everything with Tab, changes the folder with Enter, and has buttons', async () => {
    const { add, added } = dialog();
    await flush();
    add.handleKey(`paste:magnet:?xt=urn:btih:${'ab'.repeat(20)}`);
    add.handleKey('tab');
    expect(frame(add).text).toMatch(/❯ Save in {2}~\/Downloads {2}enter: change/);
    expect(frame(add).cursor).toBeUndefined();
    add.handleKey('enter');
    const at = frame(add);
    expect(at.cursor!.col).toBe(at.lines[at.cursor!.row]!.indexOf('~/Downloads') + '~/Downloads'.length);
    add.handleKey('ctrl-u'); // emptied: the default comes back
    add.handleKey('enter');
    expect(frame(add).text).toMatch(/Save in {2}~\/Downloads[^]*❯ \[ Add \]/);
    expect(added).toEqual([]);
    add.handleKey('up');
    add.handleKey('up');
    add.handleKey('ctrl-u');
    type(add, '/data');
    add.handleKey('enter');
    add.handleKey('right');
    expect(frame(add).text).toContain('❯ [ Cancel ]');
    add.handleKey('tab'); // around to the first field
    expect(frame(add).cursor).toBeDefined();
    add.handleKey('enter');
    await flush();
    expect(added).toEqual([expect.objectContaining({ outputDir: path.resolve('/data'), seed: false })]);

    const other = dialog();
    for (const key of ['shift-tab', 'down', 'down', 'down', 'down', 'enter']) other.add.handleKey(key);
    expect(other.add.closed).toBe(true); // Cancel
    expect(other.added).toEqual([]);
  });

  it('never draws wider than the terminal, with a 2 KiB magnet link, down to tiny sizes', async () => {
    const { add } = dialog();
    await flush(); // the save folder
    add.handleKey(`paste:${MAGNET_2K}`);
    const screen = Array.from({ length: 30 }, (_, i) => `${'日本語'.repeat(30)} line ${i}`);
    for (const [width, height] of [[200, 60], [80, 24], [40, 12], [20, 8], [5, 3]] as const) {
      for (const theme of [PLAIN_THEME, createTheme(true)]) {
        const { lines, cursor } = overlay(screen, add, width, height, theme);
        expect(lines.length).toBeLessThanOrEqual(height);
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        if (cursor) {
          expect(cursor.row).toBeLessThan(height);
          expect(cursor.col).toBeLessThan(width);
        }
      }
    }
  });
});

describe('the remove dialog', () => {
  function dialog(overrides: Partial<RemoveDialogOptions> = {}) {
    const removed: boolean[] = [];
    const said: string[] = [];
    const remove = new RemoveDialog({
      torrent: summary(1, { name: 'ubuntu.iso' }),
      files: async () => ({ files: 1, bytes: 5 * 1024 * 1024, outputPath: '/data/ubuntu.iso' }),
      remove: async (deleteFiles) => {
        removed.push(deleteFiles);
        return deleteFiles ? 'Removed, deleted its files' : 'Removed, kept its files';
      },
      done: (message) => said.push(message),
      update: () => {},
      ...overrides,
    });
    return { remove, removed, said };
  }

  it('keeps the files by default', async () => {
    const { remove, removed, said } = dialog();
    await flush();
    expect(frame(remove).text).toMatch(/Remove "ubuntu\.iso"\?[\s\S]*❯ Remove from the list \(keep the files\)[\s\S]*Delete the files too \(5\.2 MB\)[^\n]*\n[^\n]* {4}in \/data\/ubuntu\.iso[\s\S]*Cancel/);
    remove.handleKey('enter');
    await flush();
    expect(removed).toEqual([false]);
    expect(said).toEqual(['Removed, kept its files']);
    expect(remove.closed).toBe(true);
  });

  it('deletes files only after a second answer, which is No unless changed, Esc and Cancel close', async () => {
    const { remove, removed } = dialog();
    await flush();
    remove.handleKey('down');
    remove.handleKey('enter');
    expect(frame(remove).text).toMatch(/Delete the files of "ubuntu\.iso"\?[\s\S]*This deletes 5\.2 MB in \/data\/ubuntu\.iso from disk\.[\s\S]*❯ No, keep them[\s\S]*Yes, delete them/);
    for (const key of ['enter', 'n']) {
      remove.handleKey(key); // Enter twice deletes nothing
      expect(frame(remove).text).toContain('Remove "ubuntu.iso"?');
      expect(removed).toEqual([]);
      remove.handleKey('enter');
    }
    remove.handleKey('x'); // no answer
    expect(frame(remove).text).toContain('No, keep them');
    remove.handleKey('down');
    remove.handleKey('enter');
    await flush();
    expect(removed).toEqual([true]);

    const cancelled = dialog();
    cancelled.remove.handleKey('down');
    cancelled.remove.handleKey('down');
    cancelled.remove.handleKey('enter');
    expect(cancelled.remove.closed).toBe(true);
    const escaped = dialog();
    escaped.remove.handleKey('down');
    escaped.remove.handleKey('enter');
    escaped.remove.handleKey('escape');
    expect(escaped.remove.closed).toBe(true);
    expect([...cancelled.removed, ...escaped.removed]).toEqual([]);
  });

  it("shows the daemon's error without closing", async () => {
    const { remove, said } = dialog({
      remove: async () => {
        throw new Error('No torrent 1 in the library');
      },
    });
    remove.handleKey('enter');
    await flush();
    expect(remove.closed).toBe(false);
    expect(frame(remove).text).toContain('No torrent 1 in the library');
    expect(said).toEqual([]);
  });
});

describe('opening the save folder', () => {
  it('uses the platform file manager, only with a display', () => {
    expect(folderOpener('darwin', {})).toBe('open');
    expect(folderOpener('darwin', { SSH_CONNECTION: '1 2 3 4' })).toBeUndefined();
    expect(folderOpener('win32', {})).toBe('explorer');
    expect(folderOpener('linux', {})).toBeUndefined();
    expect(folderOpener('linux', { DISPLAY: ':0' })).toBe('xdg-open');
    expect(folderOpener('freebsd', { WAYLAND_DISPLAY: 'wayland-0' })).toBe('xdg-open');
  });

  it("starts it without waiting, and reports if it can't start", () => {
    const child = Object.assign(new EventEmitter(), { unref: jest.fn() });
    const spawn = jest.fn(() => child);
    const onError = jest.fn();
    expect(openFolder('/data', onError, { platform: 'linux', env: { DISPLAY: ':0' }, spawn: spawn as never })).toBe(true);
    expect(spawn).toHaveBeenCalledWith('xdg-open', ['/data'], { detached: true, stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalled();
    child.emit('error', new Error('spawn xdg-open ENOENT'));
    expect(onError).toHaveBeenCalledWith(new Error('spawn xdg-open ENOENT'));
    expect(openFolder('/data', onError, { platform: 'linux', env: {}, spawn: spawn as never })).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe('dialogs in the dashboard', () => {
  const INFO: DaemonInfo = { pid: 1, startedAt: new Date().toISOString(), home: '/s', log: '/s/l', settings: { port: 6881, dht: true, udp: true, mapPort: true }, counts: {} };

  function dashboard(openFolderStub?: (dir: string) => boolean) {
    const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: jest.fn(), setEncoding: jest.fn(), resume: jest.fn(), pause: jest.fn() });
    const app = new DashboardApp(
      { home: dir, input, output: { write: () => true }, theme: PLAIN_THEME, cwd: dir, ...(openFolderStub && { openFolder: openFolderStub }) },
      new ListView(),
    );
    app.connected(INFO, 'bittorrent-ts 1.0.0');
    app.torrents([summary(1, { name: 'ubuntu.iso', outputPath: path.join(dir, 'ubuntu.iso'), outputDir: dir }), summary(2)]);
    return app;
  }

  it('sends every key to an open dialog, and gives the screen back exactly when it closes', async () => {
    const app = dashboard();
    const before = app.render(100, 30);
    app.handleKey('d');
    expect(app.openDialog).toBeInstanceOf(RemoveDialog);
    const withDialog = app.render(100, 30);
    expect(withDialog.join('\n')).toContain('Remove "ubuntu.iso"?');
    expect(withDialog).toHaveLength(30);
    app.handleKey('q'); // not "leave"
    app.handleKey('j');
    app.handleKey('?');
    expect(app.openDialog).toBeDefined();
    app.handleKey('escape');
    expect(app.openDialog).toBeUndefined();
    expect(app.render(100, 30)).toEqual(before);

    app.handleKey('a');
    await flush();
    expect(app.openDialog).toBeInstanceOf(AddDialog);
    type(app, 'qpd');
    expect(app.render(100, 30).join('\n')).toContain('qpd');
    app.handleKey('ctrl-c'); // closes the dialog, not the dashboard
    expect(app.openDialog).toBeUndefined();
  });

  it('acts on the open torrent in the show view, and leaves it when it is removed', async () => {
    const app = dashboard();
    app.handleKey('j');
    app.handleKey('enter');
    expect(app.shown?.infoHash).toBe(hash(2));
    expect(app.render(120, 30).join('\n')).toMatch(/❯ Pause +p\n[^]*Remove +d/);
    app.handleKey('d');
    expect(app.render(120, 30).join('\n')).toContain('Remove "torrent-2.iso"?');
    app.handleKey('escape');
    expect(app.shown?.infoHash).toBe(hash(2)); // Esc closed the dialog only
    app.handleKey('?');
    app.handleKey('right');
    expect(app.render(100, 60).join('\n')).toMatch(/Act on this torrent[\s\S]*F +Start it now[\s\S]*Peer flags/);
  });

  it('draws dialogs over hostile names without a line too wide, at every size', () => {
    const app = dashboard();
    const names = ['日本語のとても長いファイル名'.repeat(5), 'evil\x1b[2J\x07name', '🎬'.repeat(50), 'a/'.repeat(300)];
    app.torrents(names.map((name, i) => summary(i + 1, { name, outputPath: `/data/${name}`, error: 'x' })));
    for (const key of ['d', 'a']) {
      app.handleKey(key);
      for (const [width, height] of [[200, 60], [80, 24], [40, 12], [20, 6]] as const) {
        const lines = app.render(width, height);
        expect(lines.length).toBeLessThanOrEqual(height);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          expect(line).not.toMatch(/\x1b\[2J|\x07/);
        }
      }
      app.handleKey('escape');
    }
  });

  it('shows where a torrent is saved, and opens it only where it can', async () => {
    const opened: string[] = [];
    const app = dashboard((d) => (opened.push(d), opened.length === 1));
    app.handleKey('o');
    expect(app.render(200, 30)[28]).toBe(` #1 ubuntu.iso is saved in ${path.join(dir, 'ubuntu.iso')}`);
    expect(app.render(60, 30)[28]).toMatch(/^ #1 ubuntu\.iso is saved in \/[^ ]*…[^ ]*\/ubuntu\.iso$/); // shortened in the middle
    expect(app.render(60, 30)[28]).toHaveLength(60);
    app.handleKey('O');
    await flush();
    expect(opened).toEqual([dir]); // not a folder of its own: the folder it's saved in
    expect(app.render(200, 30)[28]).toBe(` Opened ${dir}`);
    app.handleKey('O');
    await flush();
    expect(app.render(200, 30)[28]).toBe(` No display to open it on. It's in ${dir}`);
    await fs.mkdir(path.join(dir, 'ubuntu.iso'));
    app.handleKey('O');
    await flush();
    expect(opened.at(-1)).toBe(path.join(dir, 'ubuntu.iso')); // a folder of its own
  });

  it('asks before pausing or resuming every torrent, naming how many (Story 54)', async () => {
    const app = dashboard();
    app.torrents([summary(1), summary(2), summary(3, { state: 'paused', desired: 'paused' }), summary(4, { state: 'done' })]);
    app.handleKey('P');
    expect(app.render(80, 24).join('\n')).toMatch(/Pause 2 torrents\?[^]*❯ Pause all 2[^]*Cancel/);
    app.handleKey('P'); // not an answer
    app.handleKey('down');
    app.handleKey('enter');
    expect(app.openDialog).toBeUndefined();
    await flush();
    expect(app.render(80, 24)[22]).toBe(''); // nothing was tried
    app.handleKey('P');
    app.handleKey('enter');
    await flush();
    expect(app.render(200, 24)[22]).toContain('Could not pause them: '); // no daemon here
    app.handleKey('R');
    expect(app.render(80, 24).join('\n')).toMatch(/Resume "torrent-3\.iso"\?[^]*you paused one by one/);
    app.handleKey('escape');
    app.torrents([summary(4, { state: 'done' })]);
    app.handleKey('P');
    expect(app.openDialog).toBeUndefined();
    expect(app.render(80, 24)[22]).toContain('Nothing to pause');
    expect(app.render(80, 24)[23]).not.toContain('pause'); // finished: not offered
  });

  it('draws the same border for every dialog, in ASCII without Unicode', () => {
    for (const key of ['a', 'd', 'P']) {
      const app = dashboard();
      app.handleKey(key);
      const text = app.render(80, 24).join('\n');
      expect(text).toMatch(/┌─ [^]*└─+┘/);
      const { lines } = overlay([], app.openDialog as Dialog, 80, 24, createTheme(false, false));
      expect(lines.join('\n')).toMatch(/\+- [^]*\+-+\+/);
      expect(lines.join('\n')).not.toMatch(/[│┌─❯✓]/);
    }
  });

  it("says when the daemon can't be reached", async () => {
    const app = dashboard();
    app.handleKey('p');
    await flush();
    expect(app.render(200, 30)[28]).toMatch(/^ Could not pause ubuntu\.iso: The daemon isn't running/);
    app.handleKey('+');
    await flush();
    expect(app.render(200, 30)[28]).toMatch(/^ Could not move ubuntu\.iso: /);
  });
});
