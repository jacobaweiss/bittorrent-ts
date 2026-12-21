/** Seeding and showing torrents finished in an earlier run (Story 44). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { downloadFromTorrentFile } from '../src/client';
import { ControlClient } from '../src/control';
import { RunningDaemon, startDaemonHere } from '../src/daemon';
import { DaemonLog } from '../src/daemon-log';
import { openOutput } from '../src/downloader';
import { LibraryStore } from '../src/library';
import { MissingOutputError, outputFiles, recordFiles } from '../src/output-files';
import { TorrentSummary } from '../src/summary';
import { parseTorrent } from '../src/torrent';
import { DEFAULT_SETTINGS, TorrentManager } from '../src/torrent-manager';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeMultiFileTorrent, makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
let dir: string;
let home: string;
let downloads: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-reseed-'));
  home = path.join(dir, 'home');
  downloads = path.join(dir, 'downloads');
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close(), () => fs.rm(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function torrent(name: string, length = PIECE * 8): Promise<{ fixture: TorrentFixture; payload: Buffer; file: string }> {
  const payload = crypto.randomBytes(length);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, name);
  const file = path.join(dir, `${name}.torrent`);
  await fs.writeFile(file, fixture.file);
  return { fixture, payload, file };
}

async function seed(fixture: TorrentFixture, options: MockPeerOptions = {}): Promise<MockPeer> {
  const peer = await MockPeer.start(fixture.torrent, options);
  cleanups.push(() => peer.close());
  tracker.peers.push(peer.address);
  return peer;
}

/** Takes the mock seeders away, so that only the daemon has the torrent. */
async function noSeeders(...peers: MockPeer[]): Promise<void> {
  await Promise.all(peers.map((p) => p.close()));
  tracker.peers.splice(0);
}

async function daemon(manager = {}): Promise<RunningDaemon> {
  const d = await startDaemonHere({
    home,
    overrides: { port: 0, dht: false, mapPort: false, udp: false },
    handleSignals: false,
    manager: { clientOptions: { trackerRetryDelaysMs: [], peerTimeoutMs: 3000, minAnnounceGapMs: 50 }, ...manager },
  });
  cleanups.push(() => d.shutdown());
  return d;
}

async function waitFor<T>(get: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await get();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const first = (d: RunningDaemon): TorrentSummary => d.manager.list()[0] as TorrentSummary;
const hashOf = (fixture: TorrentFixture): string => fixture.torrent.infoHash.toString('hex');
const requested = (peer: MockPeer, from = 0): number[] => [...new Set(peer.stats.requested.slice(from).map(([i]) => i as number))].sort((a, b) => a - b);
const logText = async (): Promise<string> => fs.readFile(path.join(home, 'daemon.log'), 'utf8');

describe('after a restart', () => {
  it('goes on seeding a completed torrent, without checking unchanged files, to a second client', async () => {
    const a = await torrent('a.bin');
    const seeder = await seed(a.fixture);
    let d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads, seed: true });
    await waitFor(() => first(d).state === 'seeding');
    await d.manager.flush();
    await waitFor(async () => (await new LibraryStore(home).load()).library.torrents[0]?.completedFiles?.length === 1);
    await d.shutdown();
    await noSeeders(seeder);

    d = await daemon();
    const states = new Set<string>();
    const stop = d.manager.on(() => states.add(first(d).state));
    const detail = await waitFor(async () => {
      const t = await d.manager.detail(hashOf(a.fixture));
      return t.state === 'seeding' && t.port !== undefined ? t : undefined;
    });
    stop();
    expect(states.has('checking')).toBe(false);
    expect(await logText()).toMatch(/unchanged since they were completed/);
    expect(detail.files).toEqual([{ path: 'a.bin', size: a.payload.length, doneBytes: a.payload.length, percent: 100 }]);

    // A second client finds only the daemon, and gets everything from it.
    tracker.peers.push({ ip: '127.0.0.1', port: detail.port as number });
    const other = path.join(dir, 'other');
    await fs.mkdir(other);
    const result = await downloadFromTorrentFile(a.file, { out: other + path.sep, trackerRetryDelaysMs: [], peerTimeoutMs: 3000, udp: false });
    expect(result.resumedBytes).toBe(0);
    expect(await fs.readFile(path.join(other, 'a.bin'))).toEqual(a.payload);
    await waitFor(() => first(d).uploadedBytes >= a.payload.length);
  });

  it('checks a finished torrent whose files changed, and downloads only the damaged piece', async () => {
    const a = await torrent('a.bin');
    const seeder = await seed(a.fixture);
    let d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads, seed: true });
    await waitFor(() => first(d).state === 'seeding');
    await d.shutdown();
    const output = path.join(downloads, 'a.bin');
    const handle = await fs.open(output, 'r+');
    await handle.write(Buffer.from([(a.payload[PIECE * 5] as number) ^ 0xff]), 0, 1, PIECE * 5);
    await handle.close();

    const before = seeder.stats.requested.length;
    d = await daemon();
    await waitFor(() => first(d).state === 'seeding' && first(d).doneBytes === a.payload.length);
    expect(requested(seeder, before)).toEqual([5]);
    expect(await fs.readFile(output)).toEqual(a.payload);
    expect(await logText()).toMatch(/Pieces missing or damaged in a\.bin; downloading them again/);
  });

  it('marks a finished torrent whose files are gone as missing, and recreates nothing until resumed', async () => {
    const a = await torrent('a.bin');
    const b = await torrent('b.bin');
    const seeders = [await seed(a.fixture), await seed(b.fixture)];
    let d = await daemon();
    await d.manager.add({ source: a.file, outputDir: path.join(downloads, 'seeding'), seed: true });
    await d.manager.add({ source: b.file, outputDir: path.join(downloads, 'done') });
    await waitFor(() => d.manager.list().every((t) => t.state === 'seeding' || t.state === 'done'));
    await d.shutdown();
    await fs.rm(downloads, { recursive: true });
    const connections = seeders.map((s) => s.stats.connections);

    d = await daemon();
    const [seeding, done] = await waitFor(() => {
      const list = d.manager.list();
      return list.every((t) => t.missingFiles) ? list : undefined;
    });
    for (const t of [seeding, done]) {
      expect(t).toMatchObject({ state: 'failed', missingFiles: true, doneBytes: 0 });
      expect(t?.error).toBe('Files missing — resume to download them again');
    }
    await expect(d.manager.recheck(hashOf(a.fixture))).rejects.toThrow(/missing; resume it/);
    expect((await d.manager.detail(hashOf(a.fixture))).pieces).toMatchObject({ done: 0, missing: 8 });
    await d.shutdown();
    await expect(fs.access(downloads)).rejects.toThrow(); // not even the directory

    d = await daemon();
    expect(first(d)).toMatchObject({ state: 'failed', missingFiles: true });
    await expect(fs.access(downloads)).rejects.toThrow();
    expect(seeders.map((s) => s.stats.connections)).toEqual(connections); // nobody was asked for them again

    await d.manager.resume(hashOf(a.fixture));
    await waitFor(() => first(d).state === 'seeding');
    expect(first(d).missingFiles).toBeUndefined();
    expect(await fs.readFile(path.join(downloads, 'seeding', 'a.bin'))).toEqual(a.payload);
  });
});

describe('recheck', () => {
  it('downloads only the piece a forced check finds corrupt, though size and time are unchanged', async () => {
    const a = await torrent('a.bin');
    const seeder = await seed(a.fixture);
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    await waitFor(() => first(d).state === 'done');
    await d.manager.flush();
    const output = path.join(downloads, 'a.bin');
    const { mtime } = await fs.stat(output);
    const handle = await fs.open(output, 'r+');
    await handle.write(Buffer.from([(a.payload[PIECE * 2 + 7] as number) ^ 1]), 0, 1, PIECE * 2 + 7);
    await handle.close();
    await fs.utimes(output, mtime, mtime); // bit rot: nothing to see from outside

    const before = seeder.stats.requested.length;
    const answered = await d.manager.recheck(hashOf(a.fixture));
    expect(['starting', 'checking']).toContain(answered.state);
    await waitFor(() => first(d).state === 'done' && seeder.stats.requested.length > before);
    expect(requested(seeder, before)).toEqual([2]);
    expect(await fs.readFile(output)).toEqual(a.payload);
  });

  it('answers at once for a seeding torrent, which checks in the background and seeds again', async () => {
    const a = await torrent('a.bin');
    await seed(a.fixture);
    const d = await daemon({ checkRate: PIECE * 16 });
    await d.manager.add({ source: a.file, outputDir: downloads, seed: true });
    await waitFor(() => first(d).state === 'seeding');
    const started = Date.now();
    await d.manager.recheck(hashOf(a.fixture));
    expect(Date.now() - started).toBeLessThan(100);
    await waitFor(() => first(d).state === 'checking');
    await waitFor(() => first(d).state === 'seeding');
    expect(await logText()).toMatch(/Checked the files: all 8 pieces are good/);
  });

  it('only checks a paused torrent, which stays paused, and shows its pieces from then on', async () => {
    const a = await torrent('a.bin');
    await seed(a.fixture);
    const d = await daemon({ checkRate: PIECE * 16 }); // half a second for the whole torrent
    await d.manager.add({ source: a.file, outputDir: downloads, seed: true });
    await waitFor(() => first(d).state === 'seeding');
    await d.manager.pause(hashOf(a.fixture));
    expect(first(d).state).toBe('paused');
    const output = path.join(downloads, 'a.bin');
    await fs.truncate(output, PIECE * 6); // the last two pieces are gone

    const client = await ControlClient.connect(home);
    cleanups.push(async () => client.close());
    const started = Date.now();
    await client.call('recheck', { id: hashOf(a.fixture).slice(0, 6) });
    expect(Date.now() - started).toBeLessThan(300); // the check runs in the background
    const seen = await waitFor(() => (first(d).state === 'checking' ? first(d) : undefined));
    expect(seen.checkPercent).toBeLessThan(100);
    await waitFor(() => first(d).state === 'paused' && first(d).doneBytes === PIECE * 6);
    expect((await fs.stat(output)).size).toBe(PIECE * 6); // nothing written

    const detail = await client.call<{ pieces: unknown; files: unknown }>('get', { id: '1' });
    expect(detail.pieces).toEqual({ done: 6, missing: 2, inProgress: [], bitfield: 'fc' });
    expect(detail.files).toEqual([{ path: 'a.bin', size: PIECE * 8, doneBytes: PIECE * 6, percent: 75 }]);
    expect(await logText()).toMatch(/Pieces are missing or damaged in a\.bin; resume it to download them again/);

    // Resuming it downloads the rest into the file where it is, then seeds again.
    await d.manager.resume(hashOf(a.fixture));
    await waitFor(() => first(d).state === 'seeding');
    expect(await fs.readFile(output)).toEqual(a.payload);
  });

  it('refuses a torrent whose metadata has not arrived', async () => {
    const d = await daemon();
    const magnet = `magnet:?xt=urn:btih:${'ab'.repeat(20)}`;
    await d.manager.add({ source: magnet, outputDir: downloads, paused: true });
    await expect(d.manager.recheck('ab'.repeat(20))).rejects.toThrow(/nothing to check yet/);
  });
});

describe('a stopped torrent', () => {
  it('shows the pieces and file progress saved when it stopped, also without the daemon', async () => {
    const a = await torrent('a.bin');
    await seed(a.fixture, { pieces: [0, 1, 2, 3] });
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    await waitFor(() => first(d).doneBytes >= PIECE * 4);
    await d.manager.pause(hashOf(a.fixture));
    const paused = await d.manager.detail(hashOf(a.fixture));
    expect(paused.pieces).toEqual({ done: 4, missing: 4, inProgress: [], bitfield: 'f0' });
    expect(paused.files).toEqual([{ path: 'a.bin', size: PIECE * 8, doneBytes: PIECE * 4, percent: 50 }]);
    await d.shutdown();
    expect(await fs.readFile(path.join(home, 'resume', `${hashOf(a.fixture)}.bitfield`))).toEqual(Buffer.from([0xf0]));

    const store = new LibraryStore(home);
    const offline = new TorrentManager({ store, library: (await store.load()).library, settings: DEFAULT_SETTINGS, log: new DaemonLog(path.join(dir, 'log')), offline: true });
    const detail = await offline.detail(hashOf(a.fixture));
    expect(detail.pieces?.bitfield).toBe('f0');
    expect(detail.files?.[0]?.percent).toBe(50);

    await offline.remove(hashOf(a.fixture), false);
    await expect(fs.access(path.join(home, 'resume', `${hashOf(a.fixture)}.bitfield`))).rejects.toThrow();
  });
});

describe('opening finished files in place', () => {
  const pieceLength = PIECE;
  const files = [
    { path: 'one.bin', content: crypto.randomBytes(PIECE + 300) },
    { path: 'sub/two.bin', content: crypto.randomBytes(PIECE * 2) },
  ];

  async function finished(): Promise<{ meta: ReturnType<typeof parseTorrent>; root: string }> {
    const fixture = makeMultiFileTorrent(files, pieceLength, 'http://127.0.0.1:1/announce', 'set');
    const meta = parseTorrent(fixture.file);
    const root = path.join(dir, 'set');
    for (const f of files) {
      await fs.mkdir(path.dirname(path.join(root, f.path)), { recursive: true });
      await fs.writeFile(path.join(root, f.path), f.content);
    }
    return { meta, root };
  }

  it('trusts files whose size and time are as recorded, and hashes them when asked', async () => {
    const { meta, root } = await finished();
    const two = path.join(root, 'sub', 'two.bin');
    const mtime = new Date(2026, 0, 1); // whole seconds, so that setting it again gives the same time exactly
    await fs.utimes(two, mtime, mtime);
    const recorded = await recordFiles(outputFiles(root, meta));
    expect(recorded?.map((f) => f.path)).toEqual(['one.bin', 'sub/two.bin']);
    const damaged = Buffer.from(files[1]?.content as Buffer);
    damaged[10] = (damaged[10] as number) ^ 1;
    await fs.writeFile(two, damaged);
    await fs.utimes(two, mtime, mtime);

    const trusted = await openOutput(meta, { outputPath: root, inPlace: { ...(recorded && { recorded }) } });
    expect(trusted).toMatchObject({ trusted: true, completedBytes: meta.length });
    await trusted.writer.abort();

    const checks: number[] = [];
    const checked = await openOutput(meta, { outputPath: root, inPlace: { ...(recorded && { recorded }), recheck: true }, onCheck: (p) => checks.push(p.checkedPieces) });
    expect(checked.completed).toEqual(new Set([0, 2, 3]));
    expect(checked.damagedFiles).toEqual(['one.bin', 'sub/two.bin']); // piece 1 spans both
    expect(checks.at(-1)).toBe(4);
    await checked.writer.abort();
    expect(await fs.readFile(two)).toEqual(damaged); // abort never deletes finished files
  });

  it('reads files it may not write, and writes only once a piece has to be fetched again', async () => {
    const { meta, root } = await finished();
    const one = path.join(root, 'one.bin');
    await fs.chmod(one, 0o444);
    const output = await openOutput(meta, { outputPath: root, inPlace: {} });
    expect(output.completedBytes).toBe(meta.length);
    expect(await output.writer.readPiece(0, 0, 16)).toEqual(files[0]?.content.subarray(0, 16));
    await output.writer.finish();
    expect(await output.writer.readPiece(3, 0, 16)).toBeDefined();
    await output.writer.abort();
    await fs.chmod(one, 0o644);
  });

  it('throws MissingOutputError, creating nothing, when every file is gone', async () => {
    const { meta, root } = await finished();
    await fs.rm(root, { recursive: true });
    await expect(openOutput(meta, { outputPath: root, inPlace: {} })).rejects.toThrow(MissingOutputError);
    await expect(fs.access(root)).rejects.toThrow();
  });

  it('checks no faster than the rate it is given', async () => {
    const { meta, root } = await finished();
    const started = Date.now();
    const output = await openOutput(meta, { outputPath: root, inPlace: { recheck: true }, checkRate: PIECE * 8 });
    await output.writer.abort();
    // Four pieces of 16 KiB at 128 KiB/s: 500 ms, less the limiter's burst and the first piece.
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });
});
