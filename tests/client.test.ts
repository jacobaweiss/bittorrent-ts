import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { decode, encode } from '../src/bencode';
import { ClientEvent, downloadFromTorrentFile, resolveOutputPath, safeFileName } from '../src/client';
import { startMockDhtNode } from './helpers/mock-dht';
import { MockPeer } from './helpers/mock-peer';
import { pcpReply, startMockNatPmpRouter } from './helpers/mock-router';
import { startMockUdpTracker } from './helpers/mock-udp-tracker';
import { compactPeers, makeTorrentFile, MockTracker, MockTrackerOptions, startMockTracker } from './helpers/swarm';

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

describe('downloadFromTorrentFile with the DHT and incoming peers', () => {
  let dir: string;
  let cleanups: Array<() => Promise<void>> = [];
  const payload = crypto.randomBytes(16384 * 4);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'client-dht-'));
  });

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((fn) => fn()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Writes `t.torrent` for `announce`, and starts a seed plus a DHT node that knows about it. */
  async function setup(announce: string, extraInfo: Record<string, unknown> = {}) {
    const { file, torrent } = makeTorrentFile(payload, 16384, announce, 'dht.bin', extraInfo);
    await fs.writeFile(path.join(dir, 't.torrent'), file);
    const seed = await MockPeer.start(torrent, { extended: [] });
    const node = await startMockDhtNode({ values: [compactPeers([seed.address])] });
    cleanups.push(() => seed.close(), node.close);
    return { seed, node, torrent, dht: { bootstrap: [`127.0.0.1:${node.port}`] } };
  }

  async function tracker(options: MockTrackerOptions, peers: Array<{ ip: string; port: number }> = []) {
    const started = await startMockTracker(peers, options);
    cleanups.push(() => started.close());
    return started;
  }

  const run = (options: Parameters<typeof downloadFromTorrentFile>[1] = {}) =>
    downloadFromTorrentFile('t.torrent', { cwd: dir, trackerRetryDelaysMs: [], ...options });
  const saved = async () => (await fs.readFile(path.join(dir, 'dht.bin'))).equals(payload);

  it('finishes through the DHT without waiting for a tracker that hangs', async () => {
    const { dht } = await setup((await tracker({ respond: () => 'hang' })).announceUrl);
    await run({ dht });
    expect(await saved()).toBe(true);
  });

  it('tells trackers the port the router forwards, and removes the mapping at the end', async () => {
    const router = await startMockNatPmpRouter((r) => [pcpReply(r, { externalPort: 7123 })]);
    cleanups.push(router.close);
    const mapPort = { gateway: { host: '127.0.0.1', port: router.port }, ssdp: false } as const;
    // The seed is announced only once the router has answered.
    const seedAddress: Array<{ ip: string; port: number }> = [];
    const t = await tracker({ interval: 1, respond: () => (router.requests.length > 0 ? undefined : { interval: 1, peers: Buffer.alloc(0) }) }, seedAddress);
    const { seed } = await setup(t.announceUrl);
    seedAddress.push(seed.address);

    await run({ listen: { host: '127.0.0.1' }, port: 0, mapPort, minAnnounceGapMs: 50 });
    expect(await saved()).toBe(true);
    expect(t.requests.at(-1)).toMatch(/&port=7123&.*event=completed/);
    expect(router.requests.at(-1)?.readUInt32BE(4)).toBe(0);

    const before = router.requests.length;
    await run({ listen: { host: '127.0.0.1' }, port: 0, mapPort, udp: false, out: 'again.bin' });
    expect(router.requests).toHaveLength(before); // `udp: false` means no UDP at all
  });

  it('starts with the peers of one tracker while another hangs, without the DHT', async () => {
    const hanging = await tracker({ respond: () => 'hang' });
    const peers: Array<{ ip: string; port: number }> = [];
    const good = await tracker({}, peers);
    const { seed } = await setup(hanging.announceUrl);
    peers.push(seed.address);
    const { file } = makeTorrentFile(payload, 16384, hanging.announceUrl, 'dht.bin');
    const root = decode(file);
    root['announce-list'] = [[hanging.announceUrl], [good.announceUrl]];
    await fs.writeFile(path.join(dir, 't.torrent'), encode(root));

    const started = Date.now();
    await run(); // the hanging tracker would take 15 s to time out
    expect(await saved()).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('uses the DHT for a torrent with no tracker it supports', async () => {
    const { dht } = await setup('wss://tracker.invalid/announce');
    await run({ dht });
    expect(await saved()).toBe(true);
    await expect(run()).rejects.toThrow(/No HTTP\(S\) or UDP tracker found/);
  });

  it('downloads with peers from a UDP tracker, without the DHT', async () => {
    const peers: Array<{ ip: string; port: number }> = [];
    const udp = await startMockUdpTracker({ peers: () => compactPeers(peers) });
    cleanups.push(udp.close);
    const { seed } = await setup(udp.announceUrl);
    peers.push(seed.address);
    await run();
    expect(await saved()).toBe(true);
    expect(udp.announces.map((a) => a.event)).toEqual([2, 1]);
    expect(udp.announces[1]).toMatchObject({ downloaded: payload.length, left: 0 });
  });

  it('sends no UDP at all with udp: false', async () => {
    const udp = await startMockUdpTracker();
    cleanups.push(udp.close);
    const { node, dht } = await setup(udp.announceUrl);
    await expect(run({ dht, udp: false })).rejects.toThrow(/No HTTP\(S\) tracker found \(UDP is turned off\)/);
    expect(node.queries).toEqual([]);
    expect(udp.connects).toEqual([]);
  });

  it('reports the tracker errors when the DHT finds nobody before the peer timeout', async () => {
    await setup((await tracker({ failureReason: 'unregistered torrent' })).announceUrl);
    const empty = await startMockDhtNode();
    cleanups.push(empty.close);
    const started = Date.now();
    await expect(run({ dht: { bootstrap: [`127.0.0.1:${empty.port}`] }, peerTimeoutMs: 300 })).rejects.toThrow(
      /^No peers found \(the DHT found none either\)\. All trackers failed:[\s\S]*unregistered torrent/,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(await fs.readdir(dir)).toEqual(['t.torrent']);
  });

  it('never uses the DHT or peer exchange for a private torrent', async () => {
    const peers: Array<{ ip: string; port: number }> = [];
    const { seed, node, dht } = await setup((await tracker({}, peers)).announceUrl, { private: 1 });
    peers.push(seed.address);
    await run({ dht });
    expect(await saved()).toBe(true);
    expect(node.queries).toEqual([]);
    expect(seed.stats.extended[0]?.toString('latin1')).toContain('1:mde');
  });

  it('announces the port it really listens on, and downloads from a peer that connects to it', async () => {
    const announces = await tracker({});
    const { seed, torrent } = await setup(announces.announceUrl);
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
    const { port } = taken.address() as net.AddressInfo;

    // The tracker knows no other peers, but it now lists us, so one can connect.
    const done = run({ listen: { host: '127.0.0.1' }, port });
    await waitFor(() => announces.requests.length > 0);
    const announced = Number(/&port=(\d+)/.exec(announces.requests[0] as string)?.[1]);
    expect(announced).toBeGreaterThan(port);
    expect(announced).toBeLessThanOrEqual(port + 10);
    void seed.dial(announced, torrent);
    await done;
    expect(await saved()).toBe(true);
    // The port is free again.
    await expect(seed.dial(announced, torrent)).resolves.toBeUndefined();
  });

  it('lists itself in the DHT only while it accepts connections', async () => {
    const announced = (node: { queries: Array<Record<string, any>> }) =>
      node.queries.filter((q) => String(q['q']) === 'announce_peer').map((q) => q['a']);
    const { node, dht, seed, torrent } = await setup((await tracker({})).announceUrl);
    const logs: string[] = [];
    const done = run({
      dht: { bootstrap: [...dht.bootstrap] },
      listen: { host: '127.0.0.1' },
      port: 0,
      seed: true,
      signal: AbortSignal.timeout(1500),
      onEvent: (e: ClientEvent) => e.type === 'log' && logs.push(e.message),
    });
    await waitFor(() => announced(node).length > 0);
    const { port } = announced(node)[0];
    expect(logs).toContain(`Listening for peers on port ${port}`);
    await seed.dial(port, torrent);
    await done;

    const before = announced(node).length;
    await run({ dht, out: 'again.bin' });
    expect(announced(node)).toHaveLength(before);
  });

  it('still fails at once when no tracker, DHT, or incoming peer can help', async () => {
    await setup((await tracker({})).announceUrl);
    await expect(run()).rejects.toThrow('Tracker returned no peers');
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
