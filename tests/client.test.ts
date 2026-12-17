import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { ClientEvent, downloadFromTorrentFile, resolveOutputPath, safeFileName } from '../src/client';
import { MockPeer } from './helpers/mock-peer';
import { makeTorrentFile, MockTracker, MockTrackerOptions, startMockTracker } from './helpers/swarm';

describe('safeFileName', () => {
  it('keeps ordinary names', () => {
    expect(safeFileName('debian-13.0.0-amd64-netinst.iso')).toBe('debian-13.0.0-amd64-netinst.iso');
    expect(safeFileName('a..b')).toBe('a..b');
  });

  it('strips directories so a malicious name cannot escape the target directory', () => {
    expect(safeFileName('../../.bashrc')).toBe('.bashrc');
    expect(safeFileName('/etc/passwd')).toBe('passwd');
    expect(safeFileName('..\\..\\evil.exe')).toBe('evil.exe');
    expect(safeFileName('dir/file.iso/')).toBe('file.iso');
  });

  it('removes control characters', () => {
    expect(safeFileName('bad\nname\u0007.iso')).toBe('badname.iso');
  });

  it.each(['', '.', '..', '../..', '/', '\u0001'])('rejects %j', (name) => {
    expect(() => safeFileName(name)).toThrow(/not a usable file name/);
  });
});

describe('resolveOutputPath', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'client-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('defaults to <cwd>/<torrent name>', async () => {
    await expect(resolveOutputPath('file.iso', undefined, dir)).resolves.toBe(path.join(dir, 'file.iso'));
  });

  it('uses --out as the file path', async () => {
    await expect(resolveOutputPath('file.iso', 'custom.bin', dir)).resolves.toBe(path.join(dir, 'custom.bin'));
    await expect(resolveOutputPath('file.iso', '/abs/x.bin', dir)).resolves.toBe('/abs/x.bin');
  });

  it('places the file inside --out when it is an existing directory or ends with a separator', async () => {
    await fs.mkdir(path.join(dir, 'existing'));
    await expect(resolveOutputPath('file.iso', 'existing', dir)).resolves.toBe(
      path.join(dir, 'existing', 'file.iso'),
    );
    await expect(resolveOutputPath('file.iso', 'new-dir/', dir)).resolves.toBe(
      path.join(dir, 'new-dir', 'file.iso'),
    );
  });

  it('always saves a multi-file torrent in a <name> directory', async () => {
    const multiFile = { multiFile: true };
    await expect(resolveOutputPath('dataset', undefined, dir, multiFile)).resolves.toBe(path.join(dir, 'dataset'));
    await expect(resolveOutputPath('dataset', 'out', dir, multiFile)).resolves.toBe(path.join(dir, 'out', 'dataset'));
    await expect(resolveOutputPath('dataset', 'out/', dir, multiFile)).resolves.toBe(path.join(dir, 'out', 'dataset'));
    await expect(resolveOutputPath('../../dataset', '/abs', dir, multiFile)).resolves.toBe('/abs/dataset');
  });

  it('sanitizes the torrent name in every case', async () => {
    await expect(resolveOutputPath('../escape.iso', undefined, dir)).resolves.toBe(path.join(dir, 'escape.iso'));
  });
});

describe('downloadFromTorrentFile with a live tracker', () => {
  let dir: string;
  let cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'client-live-'));
  });

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((fn) => fn()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function setup(pieces: number, trackerOptions: (peers: MockPeer[]) => MockTrackerOptions, peerOptions: Parameters<typeof MockPeer.start>[1][]) {
    const payload = crypto.randomBytes(16384 * pieces);
    const placeholder = makeTorrentFile(payload, 16384, 'http://127.0.0.1:1/announce', 'live.bin');
    const peers: MockPeer[] = [];
    for (const options of peerOptions) {
      const peer = await MockPeer.start(placeholder.torrent, options);
      cleanups.push(() => peer.close());
      peers.push(peer);
    }
    const tracker: MockTracker = await startMockTracker([], trackerOptions(peers));
    cleanups.push(() => tracker.close());
    // Same info dict (and so the same info_hash) with the real announce URL.
    const { file } = makeTorrentFile(payload, 16384, tracker.announceUrl, 'live.bin');
    await fs.writeFile(path.join(dir, 'live.torrent'), file);
    return { payload, peers, tracker };
  }

  const peerList = (...peers: MockPeer[]) => compact(peers.map((p) => p.address));
  function compact(addresses: Array<{ ip: string; port: number }>): Buffer {
    return Buffer.concat(
      addresses.map(({ ip, port }) => {
        const buf = Buffer.alloc(6);
        ip.split('.').forEach((octet, i) => buf.writeUInt8(Number(octet), i));
        buf.writeUInt16BE(port, 4);
        return buf;
      }),
    );
  }

  it('finds a new peer through a re-announce after the first one goes away', async () => {
    const { payload, peers, tracker } = await setup(
      6,
      (p) => ({
        respond: (_url, n) => ({ interval: 1800, peers: n === 0 ? peerList(p[0] as MockPeer) : peerList(p[0] as MockPeer, p[1] as MockPeer) }),
      }),
      [{ closeAfterBlocks: 2 }, { batchMs: 5 }],
    );
    const logs: string[] = [];

    const result = await downloadFromTorrentFile('live.torrent', {
      cwd: dir,
      minAnnounceGapMs: 50,
      onEvent: (e: ClientEvent) => e.type === 'log' && logs.push(e.message),
    });

    expect((await fs.readFile(result.outputPath)).equals(payload)).toBe(true);
    expect(peers[1]?.stats.blocksServed).toBeGreaterThan(0);
    expect(tracker.requests[0]).toContain('&event=started');
    expect(tracker.requests[1]).not.toContain('event=');
    expect(tracker.requests.at(-1)).toMatch(/&downloaded=98304&left=0&.*&event=completed/);
    expect(logs.some((m) => /returned 2 peers \(1 new or retried\)/.test(m))).toBe(true);
  });

  it('keeps downloading when the tracker starts failing, with a warning', async () => {
    const { payload, tracker } = await setup(
      8,
      (p) => ({ respond: (_url, n) => (n === 0 ? { interval: 1800, peers: peerList(p[0] as MockPeer) } : { status: 503 }) }),
      [{ batchMs: 40 }],
    );
    const logs: string[] = [];

    const result = await downloadFromTorrentFile('live.torrent', {
      cwd: dir,
      minAnnounceGapMs: 20,
      trackerFailureBackoffMs: 20,
      onEvent: (e: ClientEvent) => e.type === 'log' && logs.push(e.message),
    });

    expect((await fs.readFile(result.outputPath)).equals(payload)).toBe(true);
    expect(tracker.requests.length).toBeGreaterThanOrEqual(3);
    expect(logs.some((m) => /HTTP 503.*retrying in/.test(m))).toBe(true);
  });

  it('shows when the next announce is due while no peer is connected', async () => {
    const dead = await MockPeer.start(makeTorrentFile(Buffer.alloc(1), 1, 'http://x/a', 'x').torrent);
    const deadAddress = dead.address;
    await dead.close(); // the tracker will list a peer that nobody listens on
    await setup(2, () => ({ respond: () => ({ interval: 1800, peers: compact([deadAddress]) }) }), []);
    const progress: Array<number | undefined> = [];

    const error = await downloadFromTorrentFile('live.torrent', {
      cwd: dir,
      peerTimeoutMs: 1500,
      minAnnounceGapMs: 60_000,
      onEvent: (e: ClientEvent) => e.type === 'progress' && progress.push(e.progress.nextAnnounceInMs),
    }).catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/All peers disconnected with 2 of 2 pieces remaining \(no peer connected for 1\.5 s\)/);
    // Shown as "waiting for peers (next announce in ...)": the early announce is 60 s out.
    expect(progress.some((ms) => ms !== undefined && ms > 50_000 && ms <= 60_000)).toBe(true);
  });
});
