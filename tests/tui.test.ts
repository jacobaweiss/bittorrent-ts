/** The full-screen dashboard's parts (Story 41): keys, screen, list, frames and ui.json. */
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { DaemonInfo } from '../src/daemon';
import { TorrentState, TorrentSummary } from '../src/summary';
import { stripColor, visibleWidth } from '../src/text-width';
import { FAILURE_CODES } from '../src/errors';
import { createTheme, hasUnicode, PLAIN_THEME } from '../src/theme';
import { DashboardApp } from '../src/tui/dashboard-app';
import { parseKeys } from '../src/tui/keys';
import { ListView } from '../src/tui/list-view';
import { restoreOnExit, Screen } from '../src/tui/screen';
import { loadUiState, saveUiState } from '../src/tui/ui-state';
import { problemWords } from '../src/wording';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const hash = (n: number): string => n.toString(16).padStart(40, '0');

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
    doneBytes: 100 * (number % 10),
    downloadSpeed: 1024 * number,
    uploadSpeed: 0,
    peers: 3,
    etaSeconds: 90,
    downloadedBytes: 500,
    uploadedBytes: 50 * number,
    activeSeconds: 60,
    outputDir: '/home/me/Downloads',
    addedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

const INFO: DaemonInfo = {
  pid: 1,
  startedAt: new Date(NOW - 3_723_000).toISOString(),
  home: '/home/me/.state',
  log: '/home/me/.state/daemon.log',
  settings: { port: 6881, dht: true, udp: true, mapPort: true },
  counts: {},
};

const HOSTILE = ['日本語のとても長いファイル名'.repeat(5), 'evil\x1b[2J\x07name', 'e\u0301'.repeat(90), '🎬'.repeat(50), 'a'.repeat(300), ''];
const STATES: TorrentState[] = ['downloading', 'seeding', 'paused', 'done', 'failed', 'metadata', 'checking', 'starting'];

function hostileList(count: number): TorrentSummary[] {
  return Array.from({ length: count }, (_, i) =>
    summary(i + 1, {
      name: HOSTILE[i % HOSTILE.length] as string,
      state: STATES[i % STATES.length] as TorrentState,
      error: 'Tracker said: \x1b[31m' + 'no '.repeat(60),
      ...(i % 3 === 0 && { retryAt: new Date(NOW + 60_000).toISOString() }),
      ...(i % 4 === 0 && { size: undefined }),
    }),
  );
}

function app(list = new ListView(), theme = PLAIN_THEME): DashboardApp {
  return new DashboardApp({ home: '/nowhere', input: fakeInput(), output: { write: () => true }, theme }, list);
}

function fakeInput() {
  return Object.assign(new EventEmitter(), { isTTY: true, setRawMode: jest.fn(), setEncoding: jest.fn(), resume: jest.fn(), pause: jest.fn() });
}

describe('parseKeys', () => {
  it('names the keys that print nothing, and splits bursts of input', () => {
    expect(parseKeys('jk\x1b[A\x1b[B\x1bOA\x1b[5~\x1b[6~\x1b[H\x1b[F\r\t\x1b[Z\x7f\x03\x1b')).toEqual([
      'j', 'k', 'up', 'down', 'up', 'pageup', 'pagedown', 'home', 'end', 'enter', 'tab', 'shift-tab', 'backspace', 'ctrl-c', 'escape',
    ]);
    expect(parseKeys('日🎬\x1b[1;5C\x00')).toEqual(['日', '🎬']); // unknown sequences and controls are dropped
  });
});

describe('Screen', () => {
  function setup() {
    let written = '';
    const input = fakeInput();
    const output = Object.assign(new EventEmitter(), { columns: 20, rows: 4, write: (t: string) => ((written += t), true) });
    let frame = ['one', 'two', 'three'];
    const keys: string[] = [];
    const screen = new Screen({ input, output, render: () => frame, onKey: (k) => keys.push(k), minRedrawMs: 50 });
    return { input, output, screen, keys, setFrame: (f: string[]) => (frame = f), written: () => written, clear: () => (written = '') };
  }

  it('takes over the terminal, writes only the lines that changed, and gives the terminal back', () => {
    const { input, output, screen, keys, setFrame, written, clear } = setup();
    expect(written()).toBe('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[?2004h'); // and pastes marked (Story 43)
    expect(input.setRawMode).toHaveBeenCalledWith(true);
    expect(screen.size).toEqual({ width: 19, height: 4 });
    screen.drawNow();
    expect(written()).toContain('\x1b[1;1Hone\x1b[0m\x1b[K\x1b[2;1Htwo');
    clear();
    setFrame(['one', 'TWO']);
    input.emit('data', 'j\x1b[B');
    expect(keys).toEqual(['j', 'down']);
    expect(written()).toBe('\x1b[2;1HTWO\x1b[0m\x1b[K\x1b[3;1H\x1b[0m\x1b[K'); // the third line is cleared
    clear();
    output.emit('resize');
    expect(written()).toMatch(/^\x1b\[2J\x1b\[1;1Hone/); // everything again
    screen.close();
    screen.close();
    expect(written().endsWith('\x1b[?25h\x1b[?1049l')).toBe(true);
    expect(written().match(/\x1b\[\?1049l/g)).toHaveLength(1);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(input.listenerCount('data')).toBe(0);
    expect(output.listenerCount('resize')).toBe(0);
  });

  it('draws for new data at most once per interval', async () => {
    const { screen, setFrame, written, clear } = setup();
    screen.drawNow();
    clear();
    setFrame(['a']);
    screen.update();
    setFrame(['b']);
    screen.update();
    expect(written()).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(written()).toContain('\x1b[1;1Hb');
    expect(written()).not.toContain('\x1b[1;1Ha');
    screen.close();
  });

  it('is restored on exit, on a signal and on a crash', () => {
    const proc = new EventEmitter();
    const { screen, written } = setup();
    const onSignal = jest.fn();
    const onCrash = jest.fn();
    const stop = restoreOnExit(screen, { onSignal, onCrash, proc });
    proc.emit('SIGTERM', 'SIGTERM');
    expect(onSignal).toHaveBeenCalledWith('SIGTERM');
    proc.emit('uncaughtException', new Error('boom'));
    expect(onCrash).toHaveBeenCalledWith(new Error('boom'));
    expect(written().endsWith('\x1b[?25h\x1b[?1049l')).toBe(true);
    stop();
    expect(proc.eventNames()).toEqual([]);
  });
});

describe('ListView', () => {
  const keys = (list: ListView, ...ks: string[]) => ks.forEach((k) => list.handleKey(k));
  const names = (list: ListView) => list.visible().map((t) => t.number);

  it('keeps the selection on its torrent when the list re-sorts or one is removed', () => {
    const list = new ListView();
    list.setTorrents([summary(1), summary(2), summary(3)]);
    keys(list, 'j');
    expect(list.selected()?.number).toBe(2);
    keys(list, 's', 's', 's'); // by ↓ speed: fastest first
    expect(names(list)).toEqual([3, 2, 1]);
    expect(list.selected()?.number).toBe(2);
    list.setTorrents([summary(1), summary(3)]);
    expect(list.selected()?.number).toBe(1); // the one in its place
    keys(list, 'S');
    expect(names(list)).toEqual([1, 3]);
  });

  it('filters by tab and by name, and says when nothing matches', () => {
    const list = new ListView();
    list.setTorrents([summary(1, { name: 'Ubuntu.iso' }), summary(2, { state: 'seeding' }), summary(3, { state: 'failed', error: 'x' }), summary(4, { state: 'failed', error: 'x', retryAt: '2026-12-21T12:01:00Z' }), summary(5, { state: 'paused' })]);
    keys(list, 'tab');
    expect(names(list)).toEqual([1, 4]); // with the one that tries again by itself
    keys(list, '4');
    expect(names(list)).toEqual([3]);
    const area = { width: 80, height: 10, theme: PLAIN_THEME, now: NOW };
    expect(list.render(area)[0]).toBe('  All 5   Active 2   Finished 1  [Needs attention 1]');
    keys(list, '1', '/', 'u', 'B');
    expect(list.editing).toBe(true);
    expect(names(list)).toEqual([1]);
    expect(list.render(area)[0]).toMatch(/Find: uB▏ $/);
    keys(list, 'backspace', 'enter');
    expect(list.editing).toBe(false);
    keys(list, '3');
    expect(list.render(area).slice(1).join('\n')).toContain('No torrents are finished with "u" in the name.');
    expect(list.handleKey('escape')).toBeUndefined(); // clears the search first
    expect(list.handleKey('escape')).toBeUndefined(); // and never leaves
    expect(list.handleKey('q')).toEqual({ type: 'quit' });
    keys(list, '/', 'z', 'z', 'enter');
    expect(list.handleKey('enter')).toBeUndefined(); // nothing to open
    keys(list, 'escape');
    keys(list, '1');
    expect(list.handleKey('l')).toEqual({ type: 'open', torrent: expect.objectContaining({ number: 2 }) });
  });

  it('scrolls to keep the selection in view, a page at a time', () => {
    const list = new ListView();
    list.setTorrents(Array.from({ length: 40 }, (_, i) => summary(i + 1)));
    const area = { width: 80, height: 11, theme: PLAIN_THEME, now: NOW };
    list.render(area);
    keys(list, 'pagedown');
    expect(list.selected()?.number).toBe(9); // 9 rows shown, so 8 down
    keys(list, 'G');
    const lines = list.render(area);
    expect(lines[0]).toMatch(/32–40 of 40 $/);
    expect(lines.at(-2)).toMatch(/^ ❯ ↓ torrent-40\.iso/);
    // One further: the line to add another.
    keys(list, 'j', 'j');
    expect(list.selected()).toBeUndefined();
    expect(list.render(area).at(-1)).toBe(' ❯ + Add another torrent');
    expect(list.render(area).at(-2)).toMatch(/^ {3}↓ torrent-40\.iso/);
    expect(list.handleKey('enter')).toEqual({ type: 'add' });
    keys(list, 'k');
    expect(list.selected()?.number).toBe(40);
    // While searching too, where only the arrows move.
    keys(list, '/', 't', 'end', 'down');
    expect(list.selected()).toBeUndefined();
    keys(list, 'up');
    expect(list.selected()?.number).toBe(40);
    keys(list, 'escape');
    keys(list, 'g');
    expect(list.render(area)[1]).toMatch(/^ ❯ ↓ torrent-1\.iso/);
  });

  it('remembers the filter, sort and selection, but not a name search', () => {
    const list = new ListView({ filter: 'Seeding', sort: 'name', reverse: true, selected: hash(2) });
    list.setTorrents([1, 2, 3, 4, 5].map((n) => summary(n, { state: n < 3 ? 'seeding' : 'paused' })));
    expect(list.selected()?.number).toBe(2);
    expect(names(list)).toEqual([2, 1]);
    // With only a few, the filter is hidden, and hides nothing.
    list.setTorrents([summary(2, { state: 'seeding' }), summary(3, { state: 'paused' })]);
    expect(names(list)).toEqual([3, 2]);
    keys(list, '/', 'x', 'enter');
    expect(list.state).toEqual({ filter: 'Finished', sort: 'name', reverse: true, selected: hash(2) });
    expect(['Downloading', 'Seeding', 'Paused', 'Done', 'Errors', 'constructor'].map((filter) => new ListView({ filter }).state.filter)).toEqual(['Active', 'Finished', 'All', 'Finished', 'Attention', 'All']); // from before Story 52
    expect(new ListView({ filter: 'nonsense', sort: 42 as never }).state).toEqual({ filter: 'All', sort: 'added', reverse: false });
  });
});

describe('dashboard frames', () => {
  it('shows the header, the tabs, the torrents, the status line and the keys', () => {
    const dash = app();
    dash.connected(INFO, 'bittorrent-ts 1.0.0');
    dash.torrents([summary(1, { name: 'debian.iso', downloadSpeed: 2048 }), summary(2, { state: 'paused', downloadSpeed: 0, peers: undefined })]);
    dash.warning({ time: new Date(NOW).toISOString(), level: 'warning', torrent: hash(1).slice(0, 8), message: 'Piece 3 failed' });
    const lines = dash.render(100, 24, NOW);
    expect(lines).toHaveLength(24);
    expect(lines[0]).toMatch(/^ Downloads {3}1 downloading · 1 paused +↓ 2\.0 KB\/s $/);
    expect(lines.slice(2, 7)).toEqual([' ❯ ↓ debian.iso', `     ${'━'.repeat(3)}${'─'.repeat(27)}   10%   about 2 minutes left · 2.0 KB/s`, '', '   ‖ torrent-2.iso', '     Paused · 20% done']);
    expect(lines[22]).toMatch(/ warning: debian\.iso: Piece 3 failed$/);
    expect(lines[23]).toBe(' ↑↓ select  enter open  p pause  a add  d remove  s sort: added  / find  , settings  ? keys  q quit');
    expect(stripColor(dash.render(80, 24, NOW)[23] as string)).toBe(' ↑↓ select  enter open  p pause  a add  d remove  / find  ? keys  q quit');
    expect(stripColor(dash.render(64, 24, NOW)[23] as string)).toBe(' ↑↓ select  enter open  p pause  a add  ? keys  q quit');
    dash.handleKey('enter'); // the show view (tests/show-view.test.ts)
    expect(dash.render(100, 24, NOW)[0]).toMatch(/^ ↓ debian\.iso +Downloading $/);
  });

  it('explains an empty library', () => {
    const dash = app();
    dash.connected(INFO, 'bittorrent-ts 1.0.0');
    dash.torrents([]);
    const text = dash.render(80, 24, NOW).join('\n');
    expect(text).toContain('Paste a magnet link, or drop a .torrent file on this window.');
    expect(dash.render(80, 24, NOW).at(-1)).toBe(' enter add  , settings  ? keys  q quit');
    dash.handleKey('enter');
    expect(dash.render(80, 24, NOW).join('\n')).toContain('Add a torrent');
  });

  it('dims the last frame while the daemon is away', () => {
    const dash = app(new ListView(), createTheme(true));
    dash.connected(INFO, 'bittorrent-ts 1.0.0');
    dash.torrents([summary(1)]);
    dash.disconnected();
    const lines = dash.render(80, 24, NOW);
    expect(lines[2]).toBe('\x1b[2m ❯ ↓ torrent-1.iso\x1b[22m');
    expect(stripColor(lines[22] as string)).toBe(' Disconnected — reconnecting…');
    dash.connected(INFO, 'bittorrent-ts 1.0.0');
    expect(stripColor(dash.render(80, 24, NOW)[22] as string)).toBe('');
  });

  it('starts ? with the keys used most and a few words, on one page at 80×24, and has every key behind →', () => {
    const dash = app();
    dash.connected({ ...INFO, port: 51413 }, 'bittorrent-ts 1.0.0');
    dash.torrents([summary(1)]);
    for (const open of ['', 'enter']) {
      if (open !== '') dash.handleKey(open);
      dash.handleKey('?');
      const first = dash.render(79, 24, NOW);
      expect(first.join('\n')).toMatch(/The keys you need[^]*Settings[^]*What do these words mean\?[^]*Peers[^]*Seeding[^]*Magnet link[^]*bittorrent-ts 1\.0\.0 · up [^]*Port 51413 · DHT on[^]*Connected to the background process\./);
      expect(first.at(-1)).toBe(' → more keys · any other key closes'); // so it all fits
      dash.handleKey('?');
      expect(dash.render(79, 24, NOW).join('\n')).not.toContain('What do these words mean?');
    }
    dash.handleKey('escape');

    dash.handleKey('?');
    dash.handleKey('right');
    let lines = dash.render(80, 34, NOW);
    expect(lines.join('\n')).toMatch(/q {2}Ctrl\+C[\s\S]*Act on the selected torrent[\s\S]*\+ {2}- +Download it sooner or later than the others/);
    expect(lines.at(-1)).toBe(' ← back to the start · any other key closes');
    dash.handleKey('left');
    expect(dash.render(80, 34, NOW).join('\n')).toContain('What do these words mean?');
    dash.handleKey('x');

    // Too many for the screen: ↑↓ scroll to the rest, any other key goes back.
    dash.handleKey('?');
    dash.handleKey('tab');
    lines = dash.render(80, 16, NOW);
    expect(lines).toHaveLength(16);
    expect(lines[13]).toMatch(/^ {3}↓ \d+ more$/);
    expect(lines.at(-1)).toBe(' ↑↓ scroll · ← back to the start · any other key closes');
    dash.handleKey('pagedown');
    lines = dash.render(80, 16, NOW);
    expect(lines.join('\n')).toMatch(/F +Start it now[\s\S]*\(end\)/);
    dash.handleKey('x');
    expect(dash.render(80, 16, NOW).join('\n')).not.toContain('Start it now');
  });

  it('cuts nothing but names in an 80×24 terminal, and never says 100% too early (Story 47)', () => {
    const almost = summary(1, { size: 4 * 2 ** 30, doneBytes: 4 * 2 ** 30 - 16384, uploadedBytes: 2 ** 29, downloadSpeed: 3 * 2 ** 20, uploadSpeed: 2 ** 18, etaSeconds: 40_000 });
    const states = [almost, ...STATES.map((state, i) => summary(i + 2, { state, error: 'No peers', checkPercent: 40 })), summary(12, { state: 'failed', error: 'x', missingFiles: true })];
    const queued = summary(13, { state: 'queued', queue: { kind: 'download', position: 10, active: 3, limit: 3 } });
    for (const torrents of [[almost], [almost, queued], [...states, queued]]) {
      const dash = app();
      dash.connected(INFO, 'bittorrent-ts 1.0.0');
      dash.torrents(torrents);
      const lines = dash.render(79, 24, NOW); // `Screen` leaves the last column free
      const row = lines.findIndex((l) => l.includes('torrent-1.iso'));
      expect(lines.slice(row, row + (torrents.length > 2 ? 1 : 2)).join('\n')).toMatch(/ 99%/);
      expect(lines.join('\n')).not.toMatch(/\S…/);
      dash.handleKey('?');
      expect(dash.render(79, 24, NOW).join('\n')).not.toMatch(/…|100(\.0)?%|\d more/);
    }
    for (const key of ['a', 'd']) {
      const dash = app();
      dash.torrents([almost]);
      dash.handleKey(key);
      expect(dash.render(79, 24, NOW).slice(5, 20).filter((l) => l.includes('│')).join('\n')).not.toMatch(/[^: ] ?…\s*│/); // "Delete the files too (…)" waits for the size
      dash.handleKey('escape');
    }
  });

  it('never draws a line wider than the terminal, or more lines than it has, whatever the names', () => {
    const theme = createTheme(true);
    for (const count of [0, 1, 3, 8, 50]) {
      const dash = app(new ListView(), theme);
      dash.connected(INFO, 'bittorrent-ts 1.0.0');
      dash.torrents(hostileList(count));
      dash.warning({ time: new Date(NOW).toISOString(), level: 'warning', message: '\x1b[31m'.repeat(5) + 'w'.repeat(500) });
      for (const [width, height] of [[80, 24], [40, 10], [200, 60], [20, 5], [79, 3], [1, 1]] as const) {
        for (const key of ['', 'j', '?', '?', '/', 'enter', 'G', 'tab']) {
          if (key !== '') dash.handleKey(key);
          const lines = dash.render(width, height, NOW);
          expect(lines.length).toBeLessThanOrEqual(height);
          for (const line of lines) {
            expect({ count, width, height, key, w: visibleWidth(line) }).toEqual({ count, width, height, key, w: Math.min(visibleWidth(line), width) });
            expect(stripColor(line)).not.toMatch(/[\x00-\x1f]/); // no escape from a name gets through
          }
        }
      }
    }
  });
});

describe('ui.json', () => {
  it('saves and loads the state, and ignores a damaged file', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-ui-'));
    try {
      expect(await loadUiState(home)).toEqual({});
      await saveUiState(home, { filter: 'Done', sort: 'ratio', reverse: true, selected: hash(7) });
      expect(await loadUiState(home)).toEqual({ filter: 'Done', sort: 'ratio', reverse: true, selected: hash(7) });
      await fs.writeFile(path.join(home, 'ui.json'), '{"filter": 3, "selected": "../../etc", "reverse": "yes"');
      expect(await loadUiState(home)).toEqual({});
      await fs.writeFile(path.join(home, 'ui.json'), '{"filter": 3, "selected": "../../etc", "reverse": "yes", "sort": "name"}');
      expect(await loadUiState(home)).toEqual({ sort: 'name' });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('the calmer list (Story 52)', () => {
  const at = (torrents: TorrentSummary[], theme = PLAIN_THEME, height = 24) => {
    const dash = app(new ListView(), theme);
    dash.connected(INFO, 'bittorrent-ts 1.0.0');
    dash.torrents(torrents);
    return dash.render(79, height, NOW);
  };

  it('fits 5 torrents in two lines each at 80×24, even when all of them need the user', () => {
    for (const extra of [{}, { state: 'failed', errorCode: 'disk-full' }] as Array<Partial<TorrentSummary>>) {
      const lines = at([1, 2, 3, 4, 5].map((n) => summary(n, extra)));
      expect(lines.filter((l) => /torrent-\d/.test(l))).toHaveLength(5);
      expect(lines.filter((l) => /%|Your disk is full\./.test(l)).length).toBeGreaterThanOrEqual(5);
      expect(lines.filter((l) => l.includes('Free up some space'))).toHaveLength(extra.state ? 5 : 0);
    }
  });

  it('tells every state apart without color, in both layouts, also in ASCII', () => {
    const base = { downloadSpeed: 0, doneBytes: 500 };
    const states: TorrentSummary[] = [
      summary(1, base), summary(1, { ...base, peers: 0 }), summary(1, { state: 'metadata' }), summary(1, { state: 'starting' }), summary(1, { state: 'checking', checkPercent: 4 }),
      summary(1, { state: 'seeding' }), summary(1, { state: 'done' }), summary(1, { ...base, state: 'paused' }), summary(1, { state: 'stopped' }),
      summary(1, { state: 'queued' }), summary(1, { state: 'failed', errorCode: 'disk-full' }), summary(1, { state: 'failed', errorCode: 'nobody-found', retryAt: '2026-12-21T12:05:00Z' }),
    ];
    for (const theme of [PLAIN_THEME, createTheme(false, false)]) {
      for (const height of [24, 5]) {
        const seen = states.map((t) => at([t], theme, height).slice(0, -2).join('\n').replace(/^.*\n/, ''));
        expect(new Set(seen).size).toBe(states.length);
        if (!theme.symbols.barFull.includes('━')) for (const s of seen) expect(s).toMatch(/^[\x20-\x7e\n·]*$/);
      }
    }
  });

  it('gives the reason on the row in the one-line layout, whatever is selected', () => {
    const lines = at([...Array.from({ length: 14 }, (_, i) => summary(i + 1)), summary(21, { state: 'failed', errorCode: 'disk-full' })].reverse());
    expect(lines.find((l) => l.includes('torrent-21.iso'))).toMatch(/^ {3}! torrent-21\.iso +Your disk is full$/);
  });

  it('keeps every short reason in its column', () => {
    for (const errorCode of FAILURE_CODES) expect(problemWords({ errorCode }).short.length).toBeLessThanOrEqual(35);
  });

  it('knows terminals without Unicode', () => {
    expect(hasUnicode({}, 'darwin')).toBe(true);
    expect(hasUnicode({ LANG: 'en_US.UTF-8' }, 'linux')).toBe(true);
    expect(hasUnicode({ LANG: 'en_US.UTF-8', LC_ALL: 'C' }, 'linux')).toBe(false);
    expect(hasUnicode({ TERM: 'linux' }, 'linux')).toBe(false);
    expect(hasUnicode({}, 'win32')).toBe(false);
    expect(hasUnicode({ WT_SESSION: 'x' }, 'win32')).toBe(true);
  });
});
