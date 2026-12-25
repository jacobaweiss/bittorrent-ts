/** The show view of one torrent (Story 42): its tabs, the piece map, sparklines, and moving around in it. */
import { EventEmitter } from 'events';
import type { DaemonInfo } from '../src/daemon';
import { FAILURE_CODES } from '../src/errors';
import { PeerDetail, TorrentDetail, TorrentSummary } from '../src/summary';
import { stripColor, visibleWidth } from '../src/text-width';
import { createTheme, PLAIN_THEME, Theme } from '../src/theme';
import { DashboardApp } from '../src/tui/dashboard-app';
import { ListView } from '../src/tui/list-view';
import { peerAddress, peerFlags, pieceCells, piecesTab, shortDuration, shortenPath, summaryActions, truncateMiddle } from '../src/tui/show-tabs';
import { SHOW_TABS, ShowView, tabNamed } from '../src/tui/show-view';
import { HISTORY_SECONDS, sparkline, SpeedHistory } from '../src/tui/sparkline';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const HOME = '/home/me';
const PIECE = 262_144;
const hash = (n: number): string => n.toString(16).padStart(40, '0');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function peer(i: number, overrides: Partial<PeerDetail> = {}): PeerDetail {
  return {
    ip: `10.0.${i >> 8}.${i & 255}`,
    port: 6881,
    client: 'qBittorrent 4.6.5',
    source: 'tracker',
    connectedAt: ago(60_000),
    progress: 0.5,
    downloadSpeed: 1000 * i,
    uploadSpeed: 0,
    downloadedBytes: 0,
    uploadedBytes: 0,
    amInterested: true,
    peerChoking: false,
    amChoking: true,
    peerInterested: false,
    optimistic: false,
    snubbed: false,
    requests: 2,
    ...overrides,
  };
}

/** Pieces 0 to `have - 1` done, of 400. */
function bitfield(have: number, count = 400): string {
  const bits = Buffer.alloc(Math.ceil(count / 8));
  for (let i = 0; i < have; i += 1) bits[i >> 3] = (bits[i >> 3] as number) | (0x80 >> (i & 7));
  return bits.toString('hex');
}

function detail(overrides: Partial<TorrentDetail> = {}): TorrentDetail {
  return {
    number: 1,
    infoHash: hash(1),
    name: 'ubuntu.iso',
    state: 'downloading',
    desired: 'running',
    seed: false,
    source: 'torrent',
    size: 400 * PIECE,
    doneBytes: 180 * PIECE,
    downloadSpeed: 1_572_864,
    uploadSpeed: 204_800,
    peers: 3,
    etaSeconds: 250,
    downloadedBytes: 180 * PIECE,
    uploadedBytes: 20 * 1_048_576,
    activeSeconds: 600,
    outputDir: '/home/me/Downloads',
    outputPath: '/home/me/Downloads/ubuntu',
    addedAt: '2026-12-21T10:00:00Z',
    private: false,
    pieceLength: PIECE,
    pieceCount: 400,
    comment: 'Ubuntu CD',
    createdBy: 'mktorrent 1.1',
    files: [
      { path: 'ubuntu/casper/filesystem.squashfs', size: 90 * 1_048_576, doneBytes: 40 * 1_048_576, percent: 44.4 },
      { path: 'ubuntu/README', size: 230, doneBytes: 230, percent: 100 },
      { path: 'ubuntu/pool/main/l/linux/linux-image-6.8.0-generic_amd64.deb', size: 10 * 1_048_576, doneBytes: 0, percent: 0 },
    ],
    trackers: ['https://torrent.ubuntu.com/announce', 'udp://bad.example:80'],
    ratio: 0.2,
    startedAt: ago(600_000),
    runDownloadedBytes: 100 * 1_048_576,
    runUploadedBytes: 20 * 1_048_576,
    wastedBytes: PIECE,
    corruptPieces: 1,
    port: 6881,
    externalPort: 51413,
    knownPeers: 80,
    pieces: { done: 180, missing: 220, inProgress: [180, 181], bitfield: bitfield(180) },
    peerList: [peer(1), peer(2, { ip: '2001:db8::2', source: 'pex', peerChoking: true }), peer(3, { source: 'incoming', amChoking: false, peerInterested: true, optimistic: true })],
    trackerList: [
      { url: 'https://torrent.ubuntu.com/announce', tier: 0, status: 'working', lastAnnounceAt: ago(120_000), peers: 50, seeders: 900, leechers: 30, nextAnnounceAt: new Date(NOW + 252_000).toISOString() },
      { url: 'udp://bad.example:80', tier: 1, status: 'error', error: 'Connection refused', lastAnnounceAt: ago(30_000) },
    ],
    dht: { status: 'working', nodes: 120, peers: 25, lastLookupAt: ago(90_000) },
    pex: { peers: 7 },
    ...overrides,
  };
}

/** A paused torrent as the daemon reports it: no live part, files without progress. */
function paused(overrides: Partial<TorrentDetail> = {}): TorrentDetail {
  const { files, trackers } = detail();
  return {
    ...detail(),
    state: 'paused',
    desired: 'paused',
    downloadSpeed: 0,
    uploadSpeed: 0,
    files: files?.map(({ path, size }) => ({ path, size })),
    trackers,
    startedAt: undefined,
    runDownloadedBytes: undefined,
    runUploadedBytes: undefined,
    wastedBytes: undefined,
    corruptPieces: undefined,
    port: undefined,
    externalPort: undefined,
    knownPeers: undefined,
    pieces: undefined,
    peerList: undefined,
    trackerList: undefined,
    dht: undefined,
    pex: undefined,
    ...overrides,
  } as TorrentDetail;
}

function view(d: TorrentDetail, tab = 0, history = { down: [] as number[], up: [] as number[] }): ShowView {
  const v = new ShowView(d, tab, () => history, HOME);
  v.setDetail(d);
  return v;
}

const area = (width = 100, height = 30, theme: Theme = PLAIN_THEME) => ({ width, height, theme, now: NOW });
const text = (v: ShowView, width = 100, height = 30): string => v.render(area(width, height)).join('\n');

describe('the show view', () => {
  it('has a header on every tab: name, status, progress, speeds, ETA, peers and ratio', () => {
    const v = view(detail());
    const lines = v.render(area(100, 30));
    expect(lines[0]).toMatch(/^ ↓ ubuntu\.iso +Downloading $/);
    expect(lines[1]).toMatch(/^ ━+─+ {2}45% {2}47\.2 MB of 104\.9 MB$/);
    expect(visibleWidth(lines[1] as string)).toBe(100);
    expect(lines[2]).toBe(' about 4 minutes left · 1.6 MB/s · connected to 3 people · sharing 204.8 KB/s');
    expect(lines[3]).toBe(' [Summary]  Files 3   Technical details ');
    v.handleKey('6');
    expect(v.render(area(100, 30)).slice(3, 5)).toEqual(['  Summary   Files 3  [Technical details]', '    General   Peers 3   Trackers 4  [Pieces]']);
    expect(v.render(area(39, 12)).slice(3, 5)).toEqual(['  Summary  Files [Technical]', '  General  Peers  Trackers [Pieces]']);
  });

  it('shows the general details in two columns from 100 wide, one below, with the speed sparklines', () => {
    const history = { down: Array.from({ length: 120 }, (_, i) => i * 1000), up: Array.from({ length: 120 }, () => 0) };
    const wide = view(detail(), 2, history).render(area(100, 40));
    expect(wide).toContain(' Saving to   ~/Downloads/ubuntu');
    expect(wide).toContain(` Info hash   ${hash(1)}`);
    expect(wide.find((l) => l.startsWith(' Size'))).toMatch(/^ Size {8}104\.9 MB +Pieces {6}400 of 256\.0 KiB$/);
    expect(wide.find((l) => l.startsWith(' Downloaded'))).toMatch(/47\.2 MB · 104\.9 MB this run +Uploaded/);
    expect(wide.find((l) => l.startsWith(' Ratio'))).toMatch(/0\.20 +Peers {7}3 connected · 80 known$/);
    expect(wide.find((l) => l.includes('Port'))).toMatch(/Port {8}6881 \(router: 51413\) +Source/);
    expect(wide).toContain(' Comment     Ubuntu CD');
    expect(wide).toContain(' Created by  mktorrent 1.1');
    const down = wide.find((l) => l.startsWith(' ↓ last 2 min')) as string;
    expect(down).toMatch(/^ ↓ last 2 min_+\.+-+=+ {2}peak 119\.0 KB\/s$/); // no color: no Unicode either
    expect(visibleWidth(down)).toBeLessThanOrEqual(100);
    expect(wide.find((l) => l.startsWith(' ↑ last 2 min'))).toMatch(/^ ↑ last 2 min_+ {2}peak 0 B\/s$/);

    const narrow = view(detail(), 2, history).render(area(80, 40));
    expect(narrow).toContain(' Size        104.9 MB');
    expect(narrow).toContain(' Pieces      400 of 256.0 KiB');
    // With color, the blocks.
    const colored = view(detail(), 2, history).render(area(80, 40, createTheme(true))).map(stripColor);
    expect(colored.find((l) => l.startsWith(' ↓ last 2 min'))).toMatch(/^ ↓ last 2 min▂+▃+.*█+ {2}peak/);
    expect(view(detail(), 2).render(area(80, 40))).toContain(' Speeds      shown from the next second');
  });

  it('lists the files with sizes and progress, shortens long paths in the middle, sorts, and shows the full path below', () => {
    const v = view(detail(), 1);
    let lines = v.render(area(80, 20));
    expect(lines[5]).toMatch(/^ {3}Path +Size +Done$/);
    expect(lines[6]).toMatch(/^ ❯ ubuntu\/casper\/filesystem\.squashfs +94\.4 MB {2}━{6}─{7} {2}44\.4%$/);
    expect(lines[7]).toMatch(/^ {3}ubuntu\/…\/linux-image-6\.8\.0-generic_amd64\.deb +10\.5 MB {2}─{13} {3}0\.0%$/);
    expect(lines[8]).toMatch(/^ {3}ubuntu\/README +230 B {2}━{13} {3}100%$/);
    expect(v.statusText(PLAIN_THEME, 80)).toBe(' ubuntu/casper/filesystem.squashfs');
    v.handleKey('j');
    v.render(area(80, 20));
    expect(v.statusText(PLAIN_THEME, 80)).toBe(' ubuntu/pool/main/l/linux/linux-image-6.8.0-generic_amd64.deb');
    expect(v.statusText(PLAIN_THEME, 30)).toMatch(/^ linux-image-.*….*amd64\.deb$/); // shortened to fit, in the middle
    expect(visibleWidth(v.statusText(PLAIN_THEME, 30) as string)).toBeLessThanOrEqual(30);
    v.handleKey('s'); // by size: the selection stays on its file
    lines = v.render(area(80, 20));
    expect(lines[6]).toMatch(/^ {3}ubuntu\/casper/);
    expect(lines[7]).toMatch(/^ ❯ ubuntu\/…\/linux-image/);
    expect(v.keys()[0]).toContain('s sort: size');
    v.handleKey('s'); // by progress
    expect(v.render(area(80, 20))[6]).toMatch(/README/);
    // A single-file torrent: one row.
    expect(text(view(detail({ files: [{ path: 'ubuntu.iso', size: 100, doneBytes: 50, percent: 50 }] }), 1))).toMatch(/❯ ubuntu\.iso +100 B {2}━+─+ {2}50\.0%/);
  });

  it('lists the peers with their flags, fastest first, IPv6 in brackets, keeping the selection on its peer as they re-sort', () => {
    const v = view(detail(), 3);
    let lines = v.render(area(100, 20));
    expect(lines[6]).toMatch(/^ {3}Address +Client +Flags +Has +↓ +↑ +From$/);
    expect(lines[7]).toMatch(/^ ❯ 10\.0\.0\.3:6881 +qBittorrent 4\.6\.5 +DUOI +50% +3\.0 KB\/s +- +incoming$/);
    expect(lines[8]).toMatch(/^ {3}\[2001:db8::2\]:6881 +qBittorrent 4\.6\.5 +dX +50% +2\.0 KB\/s +- +PEX$/);
    expect(lines[9]).toMatch(/^ {3}10\.0\.0\.1:6881 .* D +50% +1\.0 KB\/s +- +tracker$/);
    v.handleKey('j'); // the IPv6 one
    v.setDetail(detail({ peerList: [peer(1, { downloadSpeed: 9000 }), peer(2, { ip: '2001:db8::2', downloadSpeed: 1 }), peer(3)] }));
    lines = v.render(area(100, 20));
    expect(lines[9]).toMatch(/^ ❯ \[2001:db8::2\]:6881/); // last now, still selected
    v.handleKey('s');
    expect(v.keys()[0]).toContain('s sort: ↑ speed');
    // Narrow: the least useful columns go first.
    expect(view(detail(), 3).render(area(40, 12))[5]).toMatch(/^ {3}Address +↓$/);
  });

  it('lists the trackers, then DHT and PEX, with errors underneath', () => {
    const lines = view(detail(), 4).render(area(100, 20));
    expect(lines[6]).toMatch(/^ {3}Tier +Status +Peers +Seed\/leech +Last +Next +Tracker$/);
    expect(lines[7]).toMatch(/^ {6}1 {2}Working +50 +900\/30 {2}2m 0s ago {3}in 4m 12s {4}https:\/\/torrent\.ubuntu\.com\/announce$/);
    expect(lines[8]).toMatch(/^ {6}2 {2}Error +- +- {2}30s ago +- +udp:\/\/bad\.example:80$/);
    expect(lines[9]).toMatch(/^ +Connection refused$/);
    expect(lines[10]).toMatch(/^ +Working +25 +- {2}1m 30s ago +- +DHT \(120 nodes\)$/);
    expect(lines[11]).toMatch(/^ +Working +7 .*PEX$/);
  });

  it('draws the piece map with pieces in progress, its legend and the count', () => {
    const lines = view(detail(), 5).render(area(60, 20));
    const map = lines.slice(6, -2);
    expect(map.join('')).toMatch(/^ #{58} #{58} #{58} #{6}\+\+\.+/);
    expect(lines.at(-2)).toBe(' 180 of 400 pieces · 2 downloading');
    expect(lines.at(-1)).toBe(' # have  . missing  + downloading');
    // In a smaller room, groups of pieces.
    const small = view(detail(), 5).render(area(39, 12));
    expect(small.at(-2)).toMatch(/^ 180 of 400 pieces · 2 downloading · \d…$/);
    expect(small.at(-1)).toBe(' # have : some . missing + downloading');
  });

  it('groups 100,000 pieces into cells that fit, with partly done groups and the last, smaller group right', () => {
    const count = 100_000;
    const bits = Buffer.alloc(count / 8);
    // The first 1000 done, then every other piece up to 2000, and the very last.
    for (let i = 0; i < 2000; i += 1) if (i < 1000 || i % 2 === 0) bits[i >> 3] = (bits[i >> 3] as number) | (0x80 >> (i & 7));
    bits[(count - 1) >> 3] = (bits[(count - 1) >> 3] as number) | 0x01;
    const { perCell, cells } = pieceCells(bits, count, [5000, -1, count + 3], 78 * 17);
    expect(perCell).toBe(76); // 100,000 / 1326 rounded up
    expect(cells).toHaveLength(Math.ceil(count / 76));
    expect(cells.length).toBeLessThanOrEqual(78 * 17);
    expect(cells[0]).toEqual({ fraction: 1, inProgress: false });
    expect(cells[13]?.fraction).toBeCloseTo((1000 - 13 * 76 + (14 * 76 - 1000) / 2) / 76); // pieces 988–1063: 12 done, then half
    expect(cells[20]?.fraction).toBeCloseTo(0.5);
    expect(cells[Math.floor(5000 / 76)]).toEqual({ fraction: 0, inProgress: true });
    const last = cells.at(-1) as { fraction: number };
    expect(last.fraction).toBeCloseTo(1 / (count - (cells.length - 1) * 76)); // 1 of the 60 pieces left
    // One cell per piece when they fit.
    expect(pieceCells(Buffer.from([0b10100000]), 3, [1], 10)).toEqual({
      perCell: 1,
      cells: [{ fraction: 1, inProgress: false }, { fraction: 0, inProgress: true }, { fraction: 1, inProgress: false }],
    });

    const big = detail({ pieceCount: count, pieces: { done: 1501, missing: count - 1501, inProgress: [5000], bitfield: bits.toString('hex') } });
    for (const [width, height] of [[79, 24], [39, 12], [200, 60]] as const) {
      const lines = piecesTab(big, area(width, height - 6, createTheme(true)));
      expect(lines.count + lines.foot.length).toBeLessThanOrEqual(height - 6);
      for (let i = 0; i < lines.count; i += 1) expect(visibleWidth(lines.row(i, false))).toBeLessThanOrEqual(width);
    }
  });

  it('shows a paused torrent: files without progress, no piece map, no peers, its trackers not announced', () => {
    const v = view(paused());
    expect(v.render(area(80, 24))[2]).toBe(' ');
    v.handleKey('2');
    let body = text(v, 80, 24);
    expect(body).toMatch(/❯ ubuntu\/casper\/filesystem\.squashfs +94\.4 MB\n/);
    expect(body).toContain('How much of each file is done shows while the torrent runs.');
    v.handleKey('4');
    body = text(v, 80, 24);
    expect(body).toContain("No peers: the torrent isn't running.");
    expect(body).toContain('Resume it to connect to peers.');
    v.handleKey('5');
    body = text(v, 80, 24);
    expect(body).toContain(' -  https://torrent.ubuntu.com/announce');
    expect(body).toContain("Not announcing: the torrent isn't running.");
    v.handleKey('6');
    expect(text(v, 80, 24)).toContain('The piece map is available while the torrent runs.');
    // What Story 44 saves for a stopped torrent is drawn as it is.
    const saved = view(paused({ pieces: { done: 10, missing: 390, inProgress: [], bitfield: bitfield(10) } }), 5);
    expect(text(saved, 80, 24)).toContain('10 of 400 pieces');
    // A done torrent has every piece.
    const done = view(paused({ state: 'done', doneBytes: 400 * PIECE, files: detail().files?.map((f) => ({ ...f, doneBytes: f.size, percent: 100 })) }), 5);
    expect(text(done, 80, 24)).toContain('400 of 400 pieces');
  });

  it('shows a magnet link without metadata on the summary and general pages only, and "Loading…" before the first detail', () => {
    const magnet = view(paused({ state: 'metadata', source: 'torrent', size: undefined, pieceCount: undefined, pieceLength: undefined, files: undefined, peerList: [] }));
    expect(magnet.render(area(80, 24))[1]).toBe(' Size not known until its details arrive');
    expect(text(magnet, 80, 24)).toContain('Saving in');
    magnet.handleKey('3');
    expect(text(magnet, 80, 24)).toContain(' Size        not known yet');
    for (const tab of ['2', '4', '5', '6']) {
      magnet.handleKey(tab);
      expect(text(magnet, 80, 24)).toMatch(/(Files|Peers|Trackers|Pieces): available once its details arrive\./);
    }
    const loading = new ShowView(detail(), 1);
    const lines = loading.render(area(80, 24));
    expect(lines[0]).toMatch(/^ ↓ ubuntu\.iso +Downloading $/);
    expect(lines[5]).toBe(' Loading…');
    loading.setDetail(detail({ infoHash: hash(2), name: 'another' })); // not this one's
    expect(loading.render(area(80, 24))[5]).toBe(' Loading…');
  });

  it('scrolls 500 peers smoothly: a redraw takes under 16 ms', () => {
    const many = detail({ peerList: Array.from({ length: 500 }, (_, i) => peer(i + 1, { client: `Client ${i}`, downloadSpeed: (i * 7919) % 100_000 })) });
    const v = view(many, 3);
    const theme = createTheme(true);
    v.render(area(160, 50, theme));
    const runs = 60;
    const started = process.hrtime.bigint();
    for (let i = 0; i < runs; i += 1) {
      v.handleKey(i < 40 ? 'pagedown' : 'k');
      if (i % 10 === 0) v.setDetail({ ...many, peerList: [...(many.peerList as PeerDetail[])].reverse() }); // a refresh
      v.render(area(160, 50, theme));
    }
    const ms = Number(process.hrtime.bigint() - started) / 1e6 / runs;
    expect(ms).toBeLessThan(16);
    const lines = v.render(area(160, 50, theme));
    expect(stripColor(lines.at(-1) as string)).toMatch(/^ \d+–\d+ of 500$/);
  });

  it('moves with the keys: tabs, previous and next, back, recheck', () => {
    const v = view(detail());
    expect(v.handleKey('tab')).toBeUndefined();
    expect(v.tab).toBe(1);
    v.handleKey('shift-tab');
    v.handleKey('shift-tab');
    expect(v.tab).toBe(5);
    v.handleKey('4');
    expect(v.tab).toBe(3);
    // ← and → go through every page, also those inside the technical details, and around.
    v.handleKey('1');
    const seen = SHOW_TABS.map(() => {
      v.handleKey('right');
      return SHOW_TABS[v.tab];
    });
    expect(seen).toEqual(['Files', 'General', 'Peers', 'Trackers', 'Pieces', 'Summary']);
    v.handleKey('left');
    expect(SHOW_TABS[v.tab]).toBe('Pieces');
    expect(v.handleKey(']')).toEqual({ type: 'step', by: 1 });
    expect(v.handleKey('[')).toEqual({ type: 'step', by: -1 });
    expect(v.handleKey('c')).toEqual({ type: 'recheck' });
    for (const key of ['escape', 'backspace', 'h', 'q']) expect(v.handleKey(key)).toEqual({ type: 'back' });
    expect(v.handleKey('ctrl-c')).toEqual({ type: 'quit' });
  });
});

const HOSTILE = ['日本語のとても長いファイル名'.repeat(5), 'evil\x1b[2J\x07name\u202e', 'e\u0301'.repeat(90), '🎬'.repeat(50), 'a/'.repeat(150) + 'b', ''];

function hostileDetail(i: number, theme: Theme): TorrentDetail {
  const name = HOSTILE[i % HOSTILE.length] as string;
  return detail({
    name,
    state: (['downloading', 'seeding', 'paused', 'failed', 'metadata'] as const)[i % 5],
    error: '\x1b[31mTracker said: ' + 'no '.repeat(60),
    warning: '\x07beep '.repeat(40),
    comment: HOSTILE[(i + 1) % HOSTILE.length] as string,
    createdBy: '\x1b]0;title\x07',
    outputPath: `/home/me/${name}`,
    files: HOSTILE.map((p, n) => ({ path: `${p}/${HOSTILE[(n + 2) % HOSTILE.length]}`, size: n * 1e9, doneBytes: n * 1e8, percent: n * 10 })),
    peerList: HOSTILE.map((client, n) => peer(n, { client, ip: n % 2 ? 'fe80::1:2:3:4:5:6:7' : '1.2.3.4' })),
    trackerList: HOSTILE.map((url, n) => ({ url: `http://${url}`, tier: n, status: 'error', error: `\x1b[2J${url}` })),
    dht: { status: 'error', nodes: 0, peers: 0, error: '\x1b[31m' + 'x'.repeat(300) },
    ...(!theme.color && { pieceCount: 100_000, pieces: { done: 1, missing: 99_999, inProgress: [1, 2, 3], bitfield: 'ff'.repeat(12_500) } }),
  });
}

describe('the summary (Story 53)', () => {
  const EVERY: Array<Partial<TorrentDetail>> = [
    {}, { peers: 0 }, { state: 'starting' }, { state: 'metadata', size: undefined as never, files: undefined as never }, { state: 'checking', checkPercent: 5 }, { state: 'seeding' }, { state: 'done', completedAt: ago(1000) },
    { state: 'paused', desired: 'paused' }, { state: 'stopped' }, { state: 'queued', queue: { kind: 'download', position: 2, active: 3, limit: 3 } }, { state: 'failed', missingFiles: true },
    ...FAILURE_CODES.flatMap((errorCode) => [{ state: 'failed' as const, errorCode }, { state: 'failed' as const, errorCode, retryAt: new Date(NOW + 60_000).toISOString() }]),
  ];

  it('fits 80×24 without scrolling or cutting, for every state, and keeps the technical words out', () => {
    for (const extra of EVERY) {
      const page = text(view(detail({ ...extra, error: 'ENOSPC: piece 3' })), 79, 22);
      expect(page).not.toMatch(/\d+–\d+ of \d+|…\S|\S…|ENOSPC|Info hash|[Pp]eers?\b|Ratio/);
      expect(page).toMatch(/Sav(ed|ing) in +~\/Downloads\/ubuntu/);
      expect(page).toMatch(/ ❯ .*[pOdF]\n[^]*Remove +d$/);
    }
    // Small: the actions are what stays.
    expect(view(detail({ state: 'failed', errorCode: 'no-permission' })).render(area(39, 10)).at(-1)).toMatch(/Remove +d$/);
  });

  it('offers only what applies, chosen with the arrows and done with Enter', () => {
    const offered = (extra: Partial<TorrentDetail>) => summaryActions(detail(extra)).map((a) => a.label);
    expect(offered({})).toEqual(['Pause', 'Open folder', 'Remove']);
    expect(offered({ state: 'paused', desired: 'paused' })).toEqual(['Resume', 'Open folder', 'Remove']);
    expect(offered({ state: 'queued' })).toEqual(['Start now', 'Pause', 'Open folder', 'Remove']);
    expect(offered({ state: 'done' })).toEqual(['Open folder', 'Remove']);
    expect(offered({ state: 'failed' })).toEqual(['Try again now', 'Open folder', 'Remove']);
    expect(offered({ state: 'failed', missingFiles: true })).toEqual(['Download it again', 'Remove']);
    const v = view(detail());
    text(v);
    expect(v.handleKey('enter')).toEqual({ type: 'act', key: 'p' });
    v.handleKey('down');
    v.handleKey('down');
    v.handleKey('down'); // no further
    text(v);
    expect(v.handleKey('enter')).toEqual({ type: 'act', key: 'd' });
    // The choice stays on its action when the others change.
    v.setDetail(detail({ state: 'done' }));
    expect(text(v)).toMatch(/❯ Remove/);
    expect(v.handleKey('enter')).toEqual({ type: 'act', key: 'd' });
    v.handleKey('right');
    text(v);
    expect(v.handleKey('enter')).toBeUndefined(); // on the files
  });

  it('opens the page saved before, under its old name too', () => {
    expect(['Overview', 'Files', 'Peers', 'Trackers', 'Pieces', undefined, 'nonsense'].map((name) => SHOW_TABS[tabNamed(name)])).toEqual(['Summary', 'Files', 'Peers', 'Trackers', 'Pieces', 'Summary', 'Summary']);
  });
});

describe('show view frames', () => {
  it('never draws a line wider than the terminal, or more lines than it has, whatever the names', () => {
    for (const theme of [PLAIN_THEME, createTheme(true)]) {
      for (let i = 0; i < HOSTILE.length; i += 1) {
        const d = hostileDetail(i, theme);
        const v = view(d);
        for (const [width, height] of [[39, 12], [79, 24], [99, 30], [199, 60]] as const) {
          for (const key of ['', 'j', '2', 'j', 'G', '3', 'G', '4', 'G', '5', '6', 's', '1', 'G']) {
            if (key !== '') v.handleKey(key);
            const lines = v.render(area(width, height, theme));
            const status = v.statusText(theme, width);
            expect(lines.length).toBeLessThanOrEqual(height);
            for (const line of [...lines, ...(status !== undefined ? [status] : [])]) {
              expect({ i, width, height, key, w: visibleWidth(line) }).toEqual({ i, width, height, key, w: Math.min(visibleWidth(line), width) });
              expect(stripColor(line)).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e]/); // no escape from a name gets through
            }
          }
        }
      }
    }
  });

  it('shortens text in the middle by columns, wide characters too', () => {
    expect(truncateMiddle('abcdefghij', 5)).toBe('ab…ij');
    expect(truncateMiddle('日本語日本語', 7)).toBe('日…本語');
    expect(visibleWidth(truncateMiddle('日本語日本語', 6))).toBeLessThanOrEqual(6);
    expect(truncateMiddle('abc', 1)).toBe('…');
    expect(shortenPath('a/b/c/name.ext', 12)).toBe('a/…/name.ext');
    expect(shortenPath('long-directory/b/name.ext', 12)).toBe('…/name.ext');
    expect(shortenPath('dir/a-very-long-file-name.ext', 10)).toBe('a-ver….ext');
  });

  it('names peers and their flags as other clients do', () => {
    expect(peerAddress({ ip: '::1', port: 80 })).toBe('[::1]:80');
    expect(peerFlags(peer(1, { amInterested: true, peerChoking: true, peerInterested: true, amChoking: false, snubbed: true, source: 'dht' }))).toBe('dUSH');
    expect(peerFlags(peer(1, { amInterested: false, peerInterested: true, amChoking: true }))).toBe('u');
    expect(shortDuration(252_000)).toBe('4m 12s');
    expect(shortDuration(5_000)).toBe('5s');
    expect(shortDuration(3_780_000)).toBe('1h 3m');
  });
});

describe('sparklines', () => {
  it('scales to the highest value, shows a trickle, and averages to fit', () => {
    expect(sparkline([0, 1, 50, 100], 10, false)).toBe('▁▂▅█');
    expect(sparkline([0, 1, 50, 100], 10, true)).toBe('_.-=');
    expect(sparkline([0, 0], 10, false)).toBe('▁▁');
    expect(sparkline([10, 10, 0, 0, 5, 5], 3, false)).toBe('█▁▅');
    expect(sparkline([1, 2, 3], 0, false)).toBe('');
  });

  it('keeps two minutes of each torrent, and forgets removed ones', () => {
    const history = new SpeedHistory();
    const t = (number: number, state: TorrentSummary['state'], down: number): TorrentSummary =>
      ({ number, infoHash: hash(number), state, downloadSpeed: down, uploadSpeed: 5 }) as TorrentSummary;
    for (let i = 0; i < HISTORY_SECONDS + 10; i += 1) history.record([t(1, 'downloading', i), t(2, 'paused', 99)]);
    expect(history.of(hash(1)).down).toHaveLength(HISTORY_SECONDS);
    expect(history.of(hash(1)).down.at(-1)).toBe(HISTORY_SECONDS + 9);
    expect(history.of(hash(2)).down.every((v) => v === 0)).toBe(true); // not running: nothing moves
    history.record([t(1, 'seeding', 7)]);
    expect(history.of(hash(1)).down.at(-1)).toBe(0);
    expect(history.of(hash(2)).down).toEqual([]);
  });
});

describe('the show view in the dashboard', () => {
  const INFO: DaemonInfo = { pid: 1, startedAt: ago(60_000), home: '/s', log: '/s/daemon.log', settings: { port: 6881, dht: true, udp: true, mapPort: true }, counts: {} };
  const summaries = [detail({ number: 1 }), detail({ number: 2, infoHash: hash(2), name: 'debian.iso' }), detail({ number: 3, infoHash: hash(3), name: 'arch.iso' })];

  function dashboard(): DashboardApp {
    const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: jest.fn(), setEncoding: jest.fn(), resume: jest.fn(), pause: jest.fn() });
    const app = new DashboardApp({ home: '/nowhere', input, output: { write: () => true }, theme: PLAIN_THEME }, new ListView(), 'Files');
    app.connected(INFO, 'bittorrent-ts 1.0.0');
    app.torrents(summaries);
    return app;
  }

  it('opens on Enter at the remembered tab, steps through the list, and goes back to the same selection', () => {
    const app = dashboard();
    app.handleKey('j');
    app.handleKey('enter');
    let lines = app.render(100, 30, NOW);
    expect(lines[0]).toMatch(/^ ↓ debian\.iso +Downloading $/);
    expect(lines[3]).toMatch(/\[Files\]/);
    expect(lines[5]).toBe(' Loading…');
    expect(lines.at(-1)).toBe(' ←→ tabs  ↑↓ select  s sort: name  [ ] other torrents  ? keys  esc back');
    app.detail(summaries[1] as TorrentDetail);
    expect(app.render(100, 30, NOW).join('\n')).toContain('ubuntu/README');
    app.handleKey('5'); // Trackers, remembered for the next one
    app.handleKey(']');
    lines = app.render(100, 30, NOW);
    expect(lines[0]).toMatch(/^ ↓ arch\.iso/);
    expect(lines[4]).toMatch(/\[Trackers\]/);
    app.handleKey(']');
    expect(app.render(100, 30, NOW)[28]).toBe(' That was the last torrent in the list.');
    app.handleKey('?');
    app.handleKey('right');
    expect(app.render(100, 40, NOW).join('\n')).toMatch(/Peer flags[\s\S]*D d +Downloading from it/);
    app.handleKey('x');
    app.handleKey('escape');
    expect(app.shown).toBeUndefined();
    expect(app.render(100, 30, NOW).join('\n')).toMatch(/❯ . arch\.iso/); // the one it was on
    expect(app.uiState.showTab).toBe('Trackers');
  });

  it('asks before removing when Remove is chosen on the summary', () => {
    const app = dashboard();
    app.handleKey('enter');
    app.handleKey('1');
    app.render(80, 24, NOW);
    app.handleKey('end');
    app.handleKey('enter');
    expect(app.openDialog).toBeDefined();
    expect(app.render(80, 24, NOW).join('\n')).toContain('Remove');
  });

  it('goes back to the list with a message when the open torrent is removed', () => {
    const app = dashboard();
    app.handleKey('enter');
    expect(app.shown?.infoHash).toBe(hash(1));
    app.torrents(summaries.slice(1));
    expect(app.shown).toBeUndefined();
    expect(app.render(100, 30, NOW)[28]).toBe(' #1 ubuntu.iso was removed.');
  });

  it('says the terminal is too small below 40×12, and comes back when it grows', () => {
    const app = dashboard();
    app.handleKey('enter');
    for (const [width, height] of [[38, 30], [100, 11], [10, 3], [1, 1]] as const) {
      const lines = app.render(width, height, NOW);
      expect(lines.length).toBeLessThanOrEqual(height);
      lines.forEach((line) => expect(visibleWidth(line)).toBeLessThanOrEqual(width));
      if (height >= 3 && width >= 20) expect(lines.join('\n')).toContain('Terminal too small');
    }
    expect(app.render(39, 12, NOW)).toHaveLength(12);
    expect(app.render(39, 12, NOW).join('\n')).not.toContain('too small');
  });
});
