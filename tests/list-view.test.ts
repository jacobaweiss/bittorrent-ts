import { displayPath, plainList, renderList, renderShow } from '../src/list-view';
import { TorrentDetail, TorrentSummary } from '../src/summary';
import { visibleWidth } from '../src/text-width';
import { createTheme, PLAIN_THEME } from '../src/theme';

const NOW = Date.parse('2026-12-21T12:00:00Z');

function summary(overrides: Partial<TorrentSummary> = {}): TorrentSummary {
  return {
    number: 1,
    infoHash: 'ab'.repeat(20),
    name: 'ubuntu.iso',
    state: 'downloading',
    desired: 'running',
    seed: false,
    source: 'torrent',
    size: 1000,
    doneBytes: 456,
    downloadSpeed: 2048,
    uploadSpeed: 0,
    peers: 3,
    etaSeconds: 90,
    downloadedBytes: 456,
    uploadedBytes: 100,
    activeSeconds: 60,
    outputDir: '/home/me/Downloads',
    outputPath: '/home/me/Downloads/ubuntu.iso',
    addedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

describe('renderList', () => {
  it('shows a table with the name last, and failed torrents with their error', () => {
    const lines = renderList(
      [summary(), summary({ number: 2, name: 'dead.bin', state: 'failed', error: 'No peers found', retryAt: '2026-12-21T12:01:30Z', downloadSpeed: 0, etaSeconds: undefined as never })],
      { theme: PLAIN_THEME, width: 120, now: NOW },
    );
    expect(lines).toEqual([
      '#    Done  Status             Size           ↓       Time left  Shared  Name',
      '1   45.6%  Downloading      1.0 KB    2.0 KB/s       2 minutes     10%  ubuntu.iso',
      '2   45.6%  Trying again     1.0 KB                                 10%  dead.bin',
      '   Something went wrong: No peers found',
    ]);
  });

  it('says when a finished torrent’s files are missing, and what to do', () => {
    const missing = summary({ state: 'failed', missingFiles: true, error: 'Files missing — resume to download them again', doneBytes: 0, downloadSpeed: 0, etaSeconds: undefined as never });
    expect(renderList([missing], { theme: PLAIN_THEME, width: 80, now: NOW })).toEqual([
      '#    Done  Status              Size  Shared  Name',
      '1    0.0%  Files missing     1.0 KB     10%  ubuntu.iso',
      '   The downloaded files are gone.',
      '   To download them again, run bittorrent-ts resume 1.',
    ]);
  });

  it('never draws wider than the terminal, whatever the names', () => {
    const hostile = summary({ name: '\x1b[31mred\x1b[0m 名前がとても長いトレント '.repeat(5) });
    for (const width of [40, 60, 80, 200]) {
      for (const theme of [PLAIN_THEME, createTheme(true)]) {
        for (const line of renderList([hostile, summary({ number: 10 })], { theme, width, now: NOW })) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          expect(line).not.toContain('\x1b[31mred');
        }
      }
    }
  });

  it('leaves out the least useful columns on a narrow terminal', () => {
    expect(renderList([summary()], { theme: PLAIN_THEME, width: 52, now: NOW })[0]).toBe('#    Done  Status            Size  Name');
    expect(renderList([summary()], { theme: PLAIN_THEME, width: 40, now: NOW })[0]).toBe('#    Done  Status       Name');
  });
});

describe('plainList', () => {
  it('is tab-separated with the full info hash', () => {
    expect(plainList([summary()])).toEqual([`1\t${'ab'.repeat(20)}\tdownloading\t456\t1000\t2048\t0\tubuntu.iso`]);
    expect(plainList([summary({ name: '', state: 'metadata', size: undefined as never })])[0]).toMatch(/\tmetadata\t.*\tabababab$/); // a script's words stay exact
  });
});

describe('renderShow', () => {
  it('shows the overview and the files', () => {
    const detail: TorrentDetail = { ...summary(), private: false, pieceLength: 16384, pieceCount: 1, files: [{ path: 'ubuntu.iso', size: 1000 }], trackers: ['http://t/announce'] };
    const lines = renderShow(detail, { theme: PLAIN_THEME, width: 100, now: NOW, homedir: '/home/me' });
    expect(lines[0]).toBe('ubuntu.iso');
    expect(lines[1]).toBe('  Status      Downloading · connected to 3 people · ↓ 2.0 KB/s · about 2 minutes left');
    expect(lines).toContain('  Saving to   ~/Downloads/ubuntu.iso');
    expect(lines).toContain('  Trackers    http://t/announce');
    expect(lines.slice(-2)).toEqual(['Files (1)', '  1.0 KB  ubuntu.iso']);
  });
});

describe('displayPath', () => {
  it('shortens the home directory and removes control characters', () => {
    expect(displayPath('/home/me/x\x1b[2J', '/home/me')).toBe('~/x[2J');
    expect(displayPath('/home/meow/x', '/home/me')).toBe('/home/meow/x');
  });
});
