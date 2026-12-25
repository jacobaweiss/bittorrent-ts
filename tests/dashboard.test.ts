import { ClientProgress } from '../src/client';
import { Dashboard, LiveRegion, renderDashboard } from '../src/dashboard';
import { TorrentSession } from '../src/session';
import { createTheme, PLAIN_THEME } from '../src/theme';
import { padEnd, truncate, visibleWidth } from '../src/text-width';
import { TorrentMetadata } from '../src/torrent';

const SETTINGS = ['Port 6881', 'DHT on', 'Seed off'];
const metadata = (name: string, length = 1000): TorrentMetadata =>
  ({ name, length, infoHash: Buffer.alloc(20, 0xab), pieceLength: 100, pieceHashes: new Array(10).fill(Buffer.alloc(20)), files: [], isMultiFile: false }) as unknown as TorrentMetadata;

/** A session that has downloaded `down` and uploaded `up` bytes of 1000, one second apart. */
function session(name: string, down: number, up: number, extra: Partial<ClientProgress> = {}): TorrentSession {
  let time = 0;
  const s = new TorrentSession(`${name}.torrent`, () => time);
  s.handle({ type: 'metadata', torrent: metadata(name), outputPath: `/tmp/${name}` });
  for (const factor of [0, 1]) {
    time = factor * 1000;
    s.handle({
      type: 'progress',
      progress: { completedPieces: 0, totalPieces: 10, downloadedBytes: down * factor, totalBytes: 1000, activePeers: 3, uploadedBytes: up * factor, ...extra },
    });
  }
  return s;
}

const strip = (line: string) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

describe('text width', () => {
  it('counts wide characters twice and color codes not at all', () => {
    expect(visibleWidth('\x1b[31mab\x1b[39m')).toBe(2);
    expect(visibleWidth('日本')).toBe(4);
    expect(visibleWidth('e\u0301')).toBe(1);
  });

  it('cuts to a width, keeping colors and never splitting a wide character', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('日本語', 4)).toBe('日…');
    expect(truncate('\x1b[31mabcdef\x1b[39m', 3)).toBe('\x1b[31mab…\x1b[0m');
    expect(padEnd('ab', 4)).toBe('ab  ');
  });
});

describe('renderDashboard', () => {
  it('shows each torrent with its download and upload percentage, speeds, peers, and time left', () => {
    const lines = renderDashboard({ sessions: [session('debian.iso', 500, 250)], settings: SETTINGS, width: 100, height: 30, theme: PLAIN_THEME });
    expect(lines[0]).toMatch(/^ bittorrent-ts  1 downloading +↓ 500 B\/s {2}↑ 250 B\/s $/);
    expect(lines[2]).toMatch(/^ ● debian\.iso +Downloading · connected to 3 people$/);
    expect(lines[3]).toMatch(/^ {3}↓ ━{15}─{15} +50\.0% {2}500 B \/ 1\.0 KB +500 B\/s {2}under a minute left$/);
    expect(lines[4]).toMatch(/^ {3}↑ ━{8}─{22} +25\.0% {2}250 B +250 B\/s$/);
    expect(lines.at(-1)).toBe(' Port 6881 · DHT on · Seed off');
    const narrow = renderDashboard({ sessions: [], settings: SETTINGS, width: 22, height: 30, theme: PLAIN_THEME });
    expect(narrow.slice(-2)).toEqual([' Port 6881 · DHT on', ' Seed off']);
  });

  it('switches to one line per torrent when they don\'t fit, and says how many are left out', () => {
    const sessions = Array.from({ length: 12 }, (_, i) => session(`torrent-${i}`, 100 * (i % 10), 0));
    const lines = renderDashboard({ sessions, settings: SETTINGS, width: 100, height: 10, theme: PLAIN_THEME });
    expect(lines).toHaveLength(10);
    expect(lines[2]).toMatch(/^ ● torrent-0 +Downloading +↓ +0\.0% +↑ +0\.0% /);
    expect(lines.some((l) => l.includes('… and 7 more'))).toBe(true);
  });

  it('says why a torrent failed', () => {
    const failed = new TorrentSession('x.torrent');
    failed.failed(new Error('All trackers failed'));
    const lines = renderDashboard({ sessions: [failed], settings: SETTINGS, width: 80, height: 20, theme: PLAIN_THEME });
    expect(lines[2]).toMatch(/^ ● x +Failed$/);
    expect(lines[3]).toBe('   Something went wrong: All trackers failed');
  });

  it('never draws a line wider than the terminal, or more lines than it has', () => {
    const names = ['日本語のとても長いファイル名'.repeat(5), 'x', 'e\u0301'.repeat(90), '🎬'.repeat(50), 'a'.repeat(300)];
    const theme = createTheme(true);
    for (let count = 1; count <= 8; count += 1) {
      const sessions = Array.from({ length: count }, (_, i) => session(names[i % names.length] as string, 300, 2500));
      for (const width of [20, 37, 60, 80, 133]) {
        for (const height of [1, 3, 8, 15, 40]) {
          const lines = renderDashboard({ sessions, settings: SETTINGS, width, height, theme, selected: 0, details: ['   a detail'] });
          expect(lines.length).toBeLessThanOrEqual(height);
          for (const line of lines) expect({ width, height, w: visibleWidth(line) }).toEqual({ width, height, w: Math.min(visibleWidth(line), width) });
        }
      }
    }
  });
});

describe('LiveRegion', () => {
  it('draws in place, prints above, and leaves the last drawing on screen', () => {
    const out: string[] = [];
    const region = new LiveRegion((t) => out.push(t), () => 10);
    region.draw(['one', 'two']);
    region.draw(['three', 'four', 'a line of 25 characters..']);
    region.print('log\n');
    region.draw(['five']);
    region.close();
    expect(out).toEqual([
      '\x1b[?25l',
      'one\ntwo',
      '\r\x1b[1A\x1b[Jthree\nfour\na line of 25 characters..',
      '\r\x1b[4A\x1b[J', // the long line takes 3 rows at 10 columns
      'log\n',
      'five',
      '\n\x1b[?25h',
    ]);
  });
});

describe('Dashboard keys', () => {
  function setup(sessions: TorrentSession[]) {
    let screen = '';
    const input = new (require('events').EventEmitter)() as any;
    Object.assign(input, { isTTY: true, setRawMode: jest.fn(), setEncoding: jest.fn(), resume: jest.fn(), pause: jest.fn() });
    const onQuit = jest.fn();
    const dashboard = new Dashboard(sessions, {
      stdout: { isTTY: true, columns: 100, rows: 40, write: (t: string) => ((screen += t), true) },
      stderr: { write: (t: string) => ((screen += t), true) },
      theme: PLAIN_THEME,
      errTheme: PLAIN_THEME,
      verbose: 0,
      seed: false,
      keep: true,
      settings: SETTINGS,
      keys: { input, onQuit },
    });
    const press = (keys: string) => input.emit('data', keys);
    const last = () => strip(screen.slice(screen.lastIndexOf('\x1b[J') + 3));
    return { dashboard, input, onQuit, press, last, screen: () => screen };
  }

  it('selects, shows details, stops one torrent, changes logging, and quits', () => {
    const [a, b] = [session('first.bin', 100, 0), session('second.bin', 200, 0)] as [TorrentSession, TorrentSession];
    const { dashboard, input, onQuit, press, last, screen } = setup([a, b]);
    expect(input.setRawMode).toHaveBeenCalledWith(true);
    expect(last()).toMatch(/❯ first\.bin/);
    expect(last()).toContain(' ↑↓ select  enter show details  x stop  v logging: off  q quit');

    press('\x1b[B');
    expect(last()).toMatch(/● first\.bin[\s\S]*❯ second\.bin/);
    press('\r');
    expect(last()).toMatch(/❯ second\.bin[\s\S]*Saving to  \/tmp\/second\.bin\n[\s\S]*Size       1\.0 KB in 10 pieces of 100 B · 0 done/);

    press('x');
    expect(b.controller.signal.aborted).toBe(true);
    expect(a.controller.signal.aborted).toBe(false);
    expect(screen()).toContain('Stopping second.bin...');

    press('v');
    dashboard.event(a, { type: 'log', level: 'peer-failure', message: 'gone' });
    expect(last()).toContain('v logging: summary');
    press('vv');
    dashboard.event(a, { type: 'log', level: 'info', message: 'hello' });
    expect(screen()).not.toContain('hello');

    press('q');
    press('\x03');
    expect(onQuit).toHaveBeenCalledTimes(2);
    dashboard.close();
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(input.pause).toHaveBeenCalled();
    expect(input.listenerCount('data')).toBe(0);
    expect(last()).not.toContain('q quit');
  });

  it('reads no keys when the input is not a terminal', () => {
    const input = { isTTY: false, setRawMode: jest.fn(), resume: jest.fn(), pause: jest.fn(), on: jest.fn(), off: jest.fn() };
    const dashboard = new Dashboard([session('a', 1, 0)], {
      stdout: { isTTY: true, write: () => true },
      stderr: { write: () => true },
      theme: PLAIN_THEME,
      errTheme: PLAIN_THEME,
      verbose: 0,
      seed: false,
      keep: true,
      settings: SETTINGS,
      keys: { input, onQuit: jest.fn() },
    });
    dashboard.close();
    expect(input.setRawMode).not.toHaveBeenCalled();
    expect(input.on).not.toHaveBeenCalled();
  });
});

describe('Dashboard', () => {
  it('redraws as things change, and keeps the final state and results on screen', async () => {
    let screen = '';
    const stdout = { isTTY: true, columns: 80, rows: 24, write: (t: string) => ((screen += t), true) };
    const s = session('demo.bin', 0, 0);
    const dashboard = new Dashboard([s], {
      stdout,
      stderr: { write: (t: string) => ((screen += t), true) },
      theme: PLAIN_THEME,
      errTheme: PLAIN_THEME,
      verbose: 1,
      seed: false,
      keep: true,
      settings: SETTINGS,
      refreshMs: 10,
    });
    s.handle({ type: 'log', level: 'warning', message: 'Piece 3 failed' });
    dashboard.event(s, { type: 'log', level: 'warning', message: 'Piece 3 failed' });
    s.handle({ type: 'progress', progress: { completedPieces: 10, totalPieces: 10, downloadedBytes: 1000, totalBytes: 1000, activePeers: 1, uploadedBytes: 0 } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    s.succeeded({ outputPath: '/tmp/demo.bin', totalBytes: 1000, totalPieces: 10, resumedBytes: 0, name: 'demo.bin', isMultiFile: false, elapsedMs: 1000, uploadedBytes: 0 });
    dashboard.finished(s, false);
    dashboard.close();

    expect(screen).toContain('warning: Piece 3 failed\n');
    const final = strip(screen.slice(screen.lastIndexOf('\x1b[J') + 3));
    expect(final).toMatch(/^ bittorrent-ts  1 finished/);
    expect(final).toMatch(/● demo\.bin +Finished\n {3}↓ ━{10,} +100%/);
    expect(screen.endsWith('\n\x1b[?25h')).toBe(true);
  });
});
