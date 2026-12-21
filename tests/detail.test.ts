/** Per-torrent detail (Story 40): peers, trackers, files and pieces of a running torrent. */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { encode } from '../src/bencode';
import { ClientEvent, downloadFromTorrentFile } from '../src/client';
import { DownloadOutput, DownloadSnapshot, downloadTorrent } from '../src/downloader';
import { PieceWriter } from '../src/piece-writer';
import { TorrentSession } from '../src/session';
import { LiveDetail } from '../src/summary';
import { MockPeer, TestTorrent } from './helpers/mock-peer';
import { makeMultiFileTorrent, MockTracker, startMockTracker } from './helpers/swarm';

const PIECE = 32 * 1024;

/** Verified bytes, from the bitfield in a snapshot. */
function verifiedBytes(detail: Pick<LiveDetail, 'pieces'>, total: number): number {
  const bits = Buffer.from(detail.pieces?.bitfield ?? '', 'hex');
  let bytes = 0;
  for (let i = 0; i * PIECE < total; i += 1) {
    if (((bits[i >> 3] as number) & (0x80 >> (i & 7))) !== 0) bytes += Math.min(PIECE, total - i * PIECE);
  }
  return bytes;
}

describe('the detail of a running torrent', () => {
  let dir: string;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'detail-'));
  });

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((fn) => fn()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('lists three peers with their flags and rates, both trackers, and files that add up', async () => {
    // Files whose boundaries fall inside pieces.
    const files = [
      { path: 'a.bin', content: crypto.randomBytes(40_000) },
      { path: 'sub/b.bin', content: crypto.randomBytes(1_000_000) },
      { path: 'c.bin', content: crypto.randomBytes(2_000_000) },
    ];
    const fixture = makeMultiFileTorrent(files, PIECE, 'http://127.0.0.1:1/announce', 'set');
    const peers: MockPeer[] = [];
    for (let i = 0; i < 3; i += 1) {
      // Slow enough that the download is still going when we look.
      const peer = await MockPeer.start(fixture.torrent, { blockEveryMs: 30, peerId: Buffer.from(`-qB4650-${'x'.repeat(11)}${i}`) });
      cleanups.push(() => peer.close());
      peers.push(peer);
    }
    const working: MockTracker = await startMockTracker(peers.map((p) => p.address), { interval: 600 });
    const failing: MockTracker = await startMockTracker([], { failureReason: 'torrent not registered' });
    cleanups.push(() => working.close(), () => failing.close());
    // The same info dictionary, so the same info hash, with both trackers.
    const file = Buffer.concat([
      Buffer.from('d'),
      encode('announce'),
      encode(working.announceUrl),
      encode('announce-list'),
      encode([[working.announceUrl], [failing.announceUrl]]),
      encode('comment'),
      encode('test \u0007 set'),
      encode('created by'),
      encode('mktorrent 1.1'),
      encode('info'),
      fixture.info,
      Buffer.from('e'),
    ]);
    await fs.writeFile(path.join(dir, 'set.torrent'), file);

    const controller = new AbortController();
    let snapshot: (() => LiveDetail) | undefined;
    let looked: LiveDetail | undefined;
    const download = downloadFromTorrentFile('set.torrent', {
      cwd: dir,
      udp: false,
      keepPartial: false,
      signal: controller.signal,
      onEvent: (event: ClientEvent) => {
        if (event.type === 'snapshot') snapshot = event.snapshot;
        // A third of the way, with every peer sending.
        if (event.type === 'progress' && !looked && event.progress.downloadedBytes >= fixture.payload.length / 3) {
          looked = snapshot?.();
          controller.abort();
        }
      },
    });
    await expect(download).rejects.toThrow(/aborted/);
    if (!looked) throw new Error('no snapshot');
    const detail = looked;

    expect(detail.peerList).toHaveLength(3);
    expect(detail.knownPeers).toBe(3);
    for (const peer of detail.peerList) {
      expect(peer).toMatchObject({
        ip: '127.0.0.1',
        client: 'qBittorrent 4.6.5',
        source: 'tracker',
        progress: 1,
        amInterested: true,
        peerChoking: false,
        amChoking: true, // they're seeds: nobody asked us for anything
        peerInterested: false,
        optimistic: false,
        snubbed: false,
      });
      expect(peers.map((p) => p.port)).toContain(peer.port);
      expect(peer.downloadedBytes).toBeGreaterThan(0);
      // About 16 KiB every 30 ms: plausible, if not exact on a busy machine.
      expect(peer.downloadSpeed).toBeGreaterThan(10_000);
      expect(peer.downloadSpeed).toBeLessThan(5_000_000);
      expect(peer.requests).toBeGreaterThanOrEqual(0);
    }

    const [first, second] = detail.trackerList;
    expect(first).toMatchObject({ url: working.announceUrl, tier: 0, status: 'working', peers: 3 });
    // Short of peers, it announces again early: in 30 s rather than the interval of 600 s.
    const next = Date.parse(first?.nextAnnounceAt ?? '') - Date.now();
    expect(next).toBeGreaterThan(20_000);
    expect(next).toBeLessThanOrEqual(600_000);
    expect(first?.lastAnnounceAt).toBeDefined();
    expect(second).toMatchObject({ url: failing.announceUrl, tier: 1, status: 'error' });
    expect(second?.error).toMatch(/torrent not registered/);
    expect(second?.nextAnnounceAt).toBeDefined();

    // Each file counts the verified part of the pieces it shares, so together they make what's done.
    const total = fixture.payload.length;
    expect(detail.files?.map((f) => [f.path, f.size])).toEqual(files.map((f) => [f.path, f.content.length]));
    const sum = (detail.files ?? []).reduce((s, f) => s + (f.doneBytes ?? 0), 0);
    expect(sum).toBe(verifiedBytes(detail, total));
    expect(sum).toBe(detail.runDownloadedBytes);
    expect(detail.pieces?.done).toBeGreaterThan(0);
    expect((detail.pieces?.done ?? 0) + (detail.pieces?.missing ?? 0)).toBe(Math.ceil(total / PIECE));
    expect(detail.pieces?.inProgress.length).toBeGreaterThan(0);
    expect(detail.pex).toEqual({ peers: 0 });
    expect(detail.wastedBytes).toBe(0);
    expect(detail.corruptPieces).toBe(0);
  });

  it('describes 20,000 pieces and 100 peers in under 5 ms', async () => {
    const numPieces = 20_000;
    const pieceLength = 16_384;
    const torrent: TestTorrent = {
      infoHash: crypto.randomBytes(20),
      length: numPieces * pieceLength,
      pieceLength,
      pieceHashes: Array.from({ length: numPieces }, () => crypto.randomBytes(20)),
      payload: Buffer.alloc(0), // nobody is asked for data: the peers ignore requests
    };
    // A thousand files, whose boundaries fall inside pieces.
    const fileLength = torrent.length / 1000;
    const files = Array.from({ length: 1000 }, (_, i) => ({ path: ['dir', `f${i}`], length: fileLength, offset: i * fileLength, padding: false }));
    const peers: MockPeer[] = [];
    for (let i = 0; i < 100; i += 1) {
      const peer = await MockPeer.start(torrent, { stall: true });
      cleanups.push(() => peer.close());
      peers.push(peer);
    }
    // Half done, from an earlier run, with no files on disk.
    const completed = new Set(Array.from({ length: numPieces }, (_, i) => i).filter((i) => i % 2 === 0));
    const writer = { abort: async () => undefined, finish: async () => undefined, readPiece: async () => undefined, writePiece: async () => undefined };
    const output: DownloadOutput = { writer: writer as unknown as PieceWriter, completed, completedBytes: completed.size * pieceLength };

    const controller = new AbortController();
    let snapshot: (() => DownloadSnapshot) | undefined;
    let connected!: () => void;
    const allConnected = new Promise<void>((resolve) => (connected = resolve));
    const download = downloadTorrent({ ...torrent, files, isMultiFile: true }, peers.map((p) => p.address), {
      outputPath: path.join(dir, 'big'),
      output,
      peerId: crypto.randomBytes(20),
      maxConnections: 100,
      signal: controller.signal,
      inspect: (s) => (snapshot = s),
      onProgress: (p) => p.activePeers === 100 && connected(),
    });
    download.catch(() => undefined);
    await allConnected;
    if (!snapshot) throw new Error('no snapshot');

    const firstStarted = performance.now();
    const first = snapshot(); // builds the file progress from the pieces
    const firstMs = performance.now() - firstStarted;
    const times: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const started = performance.now();
      snapshot();
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    const median = times[10] as number;
    // For the record: `SHOW_TIMES=1 npx jest detail -t 20,000` shows them.
    if (process.env['SHOW_TIMES']) console.log(`first ${firstMs.toFixed(2)} ms, then ${median.toFixed(2)} ms`);
    controller.abort();
    await download.catch(() => undefined);

    expect(first.peerList).toHaveLength(100);
    expect(first.pieces.done).toBe(numPieces / 2);
    expect(first.files).toHaveLength(1000);
    expect(first.files.reduce((s, f) => s + (f.doneBytes ?? 0), 0)).toBe(completed.size * pieceLength);
    expect(median).toBeLessThan(5);
  });
});

describe('TorrentSession.detail', () => {
  it('asks the client for a snapshot only while the torrent runs', () => {
    const session = new TorrentSession('a.torrent');
    expect(session.detail()).toBeUndefined();
    let asked = 0;
    const live = { peerList: [] } as unknown as LiveDetail;
    session.handle({ type: 'snapshot', snapshot: () => ((asked += 1), live) });
    expect(asked).toBe(0); // nothing until somebody looks
    expect(session.detail()).toBe(live);
    session.failed(new Error('boom'));
    expect(session.detail()).toBeUndefined();
    expect(asked).toBe(1);
  });
});
