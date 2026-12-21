/** The daemon and its torrent manager (Story 36), run in this process against mock swarms. */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ControlClient } from '../src/control';
import { AlreadyRunningError, loadSettings, parseSettings, RunningDaemon, startDaemonHere } from '../src/daemon';
import { DaemonLog } from '../src/daemon-log';
import { LibraryStore } from '../src/library';
import { TorrentDetail, TorrentSummary } from '../src/summary';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
let home: string;
let downloads: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-daemon-'));
  home = path.join(dir, 'home');
  downloads = path.join(dir, 'downloads');
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close(), () => fs.rm(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function torrent(name: string, length = PIECE * 4 + 10): Promise<{ fixture: TorrentFixture; payload: Buffer; file: string }> {
  const payload = crypto.randomBytes(length);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, name);
  const file = path.join(path.dirname(home), `${name}.torrent`);
  await fs.writeFile(file, fixture.file);
  return { fixture, payload, file };
}

async function seed(fixture: TorrentFixture, options: MockPeerOptions = {}): Promise<MockPeer> {
  const peer = await MockPeer.start(fixture.torrent, options);
  cleanups.push(() => peer.close());
  tracker.peers.push(peer.address);
  return peer;
}

async function daemon(manager = {}): Promise<RunningDaemon> {
  const d = await startDaemonHere({
    home,
    overrides: { port: 0, dht: false, mapPort: false, udp: false },
    handleSignals: false,
    manager: { clientOptions: { trackerRetryDelaysMs: [], peerTimeoutMs: 3000 }, ...manager },
  });
  cleanups.push(() => d.shutdown());
  return d;
}

async function waitFor<T>(get: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const state = (d: RunningDaemon, n: number): TorrentSummary | undefined => d.manager.list()[n - 1];

describe('daemon', () => {
  it('downloads two torrents at once, and remembers them', async () => {
    const a = await torrent('a.bin');
    const b = await torrent('b.bin');
    await seed(a.fixture);
    await seed(b.fixture);
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    const added = await d.manager.add({ source: b.file, outputDir: downloads });
    expect(added).toMatchObject({ existed: false, summary: { number: 2, name: 'b.bin', size: b.payload.length } });

    await waitFor(() => d.manager.list().every((t) => t.state === 'done'));
    expect(await fs.readFile(path.join(downloads, 'a.bin'))).toEqual(a.payload);
    expect(await fs.readFile(path.join(downloads, 'b.bin'))).toEqual(b.payload);
    await d.manager.flush();

    const { library } = await new LibraryStore(home).load();
    expect(library.torrents.map((t) => [t.name, t.doneBytes, t.totals.downloadedBytes, typeof t.completedAt])).toEqual([
      ['a.bin', a.payload.length, a.payload.length, 'string'],
      ['b.bin', b.payload.length, b.payload.length, 'string'],
    ]);
    expect((await d.manager.add({ source: a.file, outputDir: downloads })).existed).toBe(true);
  });

  it('resumes after a restart, downloading only the missing pieces', async () => {
    const a = await torrent('a.bin', PIECE * 8);
    const halfSeed = await seed(a.fixture, { pieces: [0, 1, 2, 3] });
    let d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    await waitFor(() => (state(d, 1)?.doneBytes ?? 0) >= PIECE * 4);
    await d.shutdown();
    await halfSeed.close();
    tracker.peers.splice(0);

    const full = await seed(a.fixture);
    d = await daemon();
    await waitFor(() => state(d, 1)?.state === 'done');
    expect(new Set(full.stats.requested.map(([i]) => i))).toEqual(new Set([4, 5, 6, 7]));
    expect(await fs.readFile(path.join(downloads, 'a.bin'))).toEqual(a.payload);
  });

  it('keeps a paused torrent paused after a restart, and resumes it on request', async () => {
    const a = await torrent('a.bin');
    await seed(a.fixture, { stall: true });
    let d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads, paused: true });
    expect(state(d, 1)).toMatchObject({ state: 'paused', desired: 'paused' });
    await d.shutdown();

    d = await daemon();
    expect(state(d, 1)?.state).toBe('paused');
    await d.manager.resume(d.manager.resolve('1'));
    await waitFor(() => state(d, 1)?.state === 'downloading');
    await d.manager.pause(d.manager.resolve('1'));
    expect(state(d, 1)?.state).toBe('paused');
  });

  it('retries a failed torrent without affecting the others', async () => {
    const good = await torrent('good.bin');
    const dead = await torrent('dead.bin');
    await seed(good.fixture);
    const d = await daemon({ retryDelaysMs: [300] });
    await d.manager.add({ source: dead.file, outputDir: downloads }); // nobody has it
    await d.manager.add({ source: good.file, outputDir: downloads });
    await waitFor(() => state(d, 2)?.state === 'done');
    const failed = await waitFor(() => (state(d, 1)?.state === 'failed' ? state(d, 1) : undefined), 15_000);
    expect(failed.retryAt).toBeDefined();
    expect(failed.error).toBeDefined();
    await seed(dead.fixture); // it appears; the retry finds it
    await waitFor(() => state(d, 1)?.state === 'done', 15_000);
    expect(state(d, 1)?.error).toBeUndefined();
  }, 30_000);

  it('removes a torrent, deleting only its own files when asked', async () => {
    const a = await torrent('a.bin');
    await seed(a.fixture);
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    await waitFor(() => state(d, 1)?.state === 'done');
    await fs.writeFile(path.join(downloads, 'mine.txt'), 'keep me');
    expect(await d.manager.filesOf(d.manager.resolve('1'))).toMatchObject({ files: 1, bytes: a.payload.length });
    expect(await d.manager.remove(d.manager.resolve('1'), true)).toEqual({ deleted: { files: 1, bytes: a.payload.length } });
    expect(await fs.readdir(downloads)).toEqual(['mine.txt']);
    expect(d.manager.list()).toEqual([]);
    expect(await new LibraryStore(home).readTorrentFile(a.fixture.torrent.infoHash.toString('hex'))).toBeUndefined();
  });

  it('refuses two torrents saved to the same place', async () => {
    const a = await torrent('same.bin');
    const other = makeTorrentFile(crypto.randomBytes(100), PIECE, tracker.announceUrl, 'same.bin');
    const otherFile = path.join(path.dirname(home), 'other.torrent');
    await fs.writeFile(otherFile, other.file);
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads, paused: true });
    await expect(d.manager.add({ source: otherFile, outputDir: downloads })).rejects.toThrow(/is saved to .*same\.bin too/);
  });

  it('allows only one daemon per state directory, and answers on its socket', async () => {
    const d = await daemon();
    await expect(daemon()).rejects.toThrow(AlreadyRunningError);
    const client = await ControlClient.connect(home);
    expect(client.info).toMatchObject({ protocol: 1, pid: process.pid });
    expect(await client.call('status')).toMatchObject({ pid: process.pid, home, counts: {} });
    client.close();
    await d.shutdown();
    expect((await fs.readdir(home)).sort()).toEqual(['daemon.log', 'library.json']); // no lock or socket left
  });

  it('sends a running torrent’s peers, trackers, files and pieces with get and subscribe', async () => {
    const a = await torrent('a.bin', PIECE * 8);
    await seed(a.fixture, { pieces: [0, 1, 2, 3] }); // half: the torrent stays running
    const d = await daemon();
    await d.manager.add({ source: a.file, outputDir: downloads });
    await waitFor(() => (state(d, 1)?.doneBytes ?? 0) >= PIECE * 4);
    const client = await ControlClient.connect(home);
    cleanups.push(async () => client.close());

    const detail = await client.call<TorrentDetail>('get', { id: '1' });
    expect(detail).toMatchObject({
      state: 'downloading',
      files: [{ path: 'a.bin', size: PIECE * 8, doneBytes: PIECE * 4, percent: 50 }],
      pieces: { done: 4, missing: 4 },
      trackerList: [{ url: tracker.announceUrl, status: 'working', peers: 1 }],
      peerList: [{ ip: '127.0.0.1', source: 'tracker', progress: 0.5 }],
      knownPeers: 1,
      ratio: 0,
    });
    expect(detail.pieces?.bitfield).toBe('f0');
    expect(detail.port).toBeGreaterThan(0);

    const events: TorrentDetail[] = [];
    await client.subscribe(['torrent'], (event, data) => event === 'torrent' && events.push(data as TorrentDetail), { id: '1' });
    const sent = await waitFor(() => events[0]);
    expect(sent.peerList).toHaveLength(1);
    expect(sent.files?.[0]?.doneBytes).toBe(PIECE * 4);
  });
});

describe('settings', () => {
  it('reads config.json, with the CLI defaults for what it leaves out', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-config-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    expect(await loadSettings(dir)).toEqual({ port: 6881, dht: true, udp: true, mapPort: true });
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ udp: false, uploadLimit: 100, downloadDir: '/media/torrents' }));
    expect(await loadSettings(dir)).toEqual({ port: 6881, dht: false, udp: false, mapPort: false, uploadLimit: 100, downloadDir: '/media/torrents' });
  });

  it('explains bad settings', () => {
    expect(() => parseSettings({ port: 70000 })).toThrow('config.json: "port" must be a whole number from 0 to 65535');
    expect(() => parseSettings({ prot: 1 })).toThrow(/unknown setting "prot"/);
    expect(() => parseSettings({ downloadDir: 'relative' })).toThrow(/absolute path/);
  });
});

describe('DaemonLog', () => {
  it('rotates at the size limit, keeping three old logs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-log-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const log = new DaemonLog(path.join(dir, 'daemon.log'), 0, 100);
    for (let i = 0; i < 20; i += 1) log.write('info', `line ${i} ${'x'.repeat(40)}`, 'abcd1234');
    log.write('peer-failure', 'not at this verbosity');
    expect((await fs.readdir(dir)).sort()).toEqual(['daemon.log', 'daemon.log.1', 'daemon.log.2', 'daemon.log.3']);
    const last = await fs.readFile(path.join(dir, 'daemon.log'), 'utf8');
    expect(last).toMatch(/\S+Z info    \[abcd1234\] line 19 x+\n$/);
    expect(last.length).toBeLessThan(200);
  });
});
