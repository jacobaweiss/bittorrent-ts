/** The words on the main screens (Story 50): none that need knowledge of torrents. */
import { EventEmitter } from 'events';
import type { DaemonInfo } from '../src/daemon';
import { formatSize } from '../src/format';
import { TorrentState, TorrentSummary } from '../src/summary';
import { visibleWidth } from '../src/text-width';
import { PLAIN_THEME } from '../src/theme';
import { DashboardApp } from '../src/tui/dashboard-app';
import { ListView } from '../src/tui/list-view';
import { shortStateWords, stateWords, timeLeft } from '../src/wording';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const JARGON = /daemon|metadata|\bpeers?\b|\bseed|ratio|announce|\bDHT\b|\bETA\b|hash|library|swarm|\d [KMGT]iB/i;
const INFO: DaemonInfo = { pid: 1, startedAt: new Date(NOW - 1000).toISOString(), home: '/h', log: '/h/l', settings: { port: 6881, dht: true, udp: true, mapPort: true }, counts: {} };

const make = (number: number, state: TorrentState, extra: Partial<TorrentSummary> = {}): TorrentSummary => ({
  number,
  infoHash: String(number).padStart(40, '0'),
  name: `file-${number}.iso`,
  state,
  desired: 'running',
  seed: false,
  source: 'torrent',
  size: 1e9,
  doneBytes: 1e8,
  downloadSpeed: 1e6,
  uploadSpeed: 1e5,
  downloadedBytes: 1e8,
  uploadedBytes: 1e7,
  activeSeconds: 60,
  outputDir: '/home/me/Downloads',
  addedAt: '2026-12-21T10:00:00Z',
  ...extra,
});

const EVERY_STATE: TorrentSummary[] = [
  make(1, 'starting'),
  make(2, 'metadata', { name: '', size: undefined as never, peers: 0 }),
  make(3, 'checking', { checkPercent: 100 }),
  make(4, 'downloading', { peers: 12, etaSeconds: 200 }),
  make(5, 'downloading', { peers: 0, nextAnnounceInMs: 60_000 }),
  make(6, 'seeding', { peers: 3 }),
  make(7, 'seeding', { peers: 0 }),
  make(8, 'queued', { queue: { kind: 'download', position: 100, active: 3, limit: 3 } }),
  make(9, 'queued', { queue: { kind: 'seed', position: 1, active: 5, limit: 5 } }),
  make(10, 'done'),
  make(11, 'paused', { desired: 'paused' }),
  make(12, 'failed', { error: 'x' }),
  make(13, 'failed', { error: 'x', retryAt: new Date(NOW + 90_000).toISOString() }),
  make(14, 'failed', { error: 'x', missingFiles: true }),
  make(15, 'stopped'),
];

function app(torrents: TorrentSummary[]): DashboardApp {
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: jest.fn(), setEncoding: jest.fn(), resume: jest.fn(), pause: jest.fn() });
  const dash = new DashboardApp({ home: '/nowhere', input, output: { write: () => true }, theme: PLAIN_THEME }, new ListView());
  dash.connected(INFO, 'bittorrent-ts 1.0.0');
  dash.torrents(torrents);
  return dash;
}

it('uses no jargon on the list, in the add and remove dialogs, or at the top of a torrent', () => {
  for (const torrents of [[], EVERY_STATE, ...EVERY_STATE.map((t) => [t])]) {
    for (const [width, height] of [[79, 24], [160, 80]] as const) {
      const dash = app(torrents);
      expect(dash.render(width, height, NOW).join('\n')).not.toMatch(JARGON);
      for (const key of ['a', 'd']) {
        dash.handleKey(key);
        expect(dash.render(width, height, NOW).join('\n')).not.toMatch(JARGON);
        if (dash.openDialog) dash.handleKey('escape');
      }
      if (torrents.length === 0) continue;
      dash.handleKey('enter');
      expect(dash.render(width, height, NOW).slice(0, 3).join('\n')).not.toMatch(JARGON);
    }
  }
});

it('says every state in words that fit where they go', () => {
  expect(EVERY_STATE.map((t) => stateWords(t, NOW))).toEqual([
    'Starting',
    'Getting details',
    'Checking files, 100%',
    'Downloading',
    'Looking for people to download from',
    'Finished · sharing with 3 people',
    'Finished · sharing with others',
    'Waiting its turn, 100th in line',
    'Finished · waiting to share with others',
    'Finished',
    'Paused',
    'Failed',
    'Trying again in 2 minutes',
    'Files missing',
    'Stopped',
  ]);
  for (const t of EVERY_STATE) expect(visibleWidth(shortStateWords(t))).toBeLessThanOrEqual(13);
});

it('says how long is left roughly, and sizes as Finder does', () => {
  expect([5, 60, 200, 3590, 7200, 172_800, 1e8].map(timeLeft)).toEqual([
    'under a minute left',
    'about 1 minute left',
    'about 3 minutes left',
    'about 1 hour left',
    'about 2 hours left',
    'about 2 days left',
    'over a month left',
  ]);
  expect([999, 1000, 999_949, 999_950, 1.1e9, 5e15].map(formatSize)).toEqual(['999 B', '1.0 KB', '999.9 KB', '1.0 MB', '1.1 GB', '5000.0 TB']);
});
