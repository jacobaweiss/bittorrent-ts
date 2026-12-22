/** One listening port, router mapping and DHT node for every torrent of a daemon (Story 46). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { RunningDaemon, startDaemonHere } from '../src/daemon';
import { PeerNetworkOptions } from '../src/peer-network';
import { serializeHandshake } from '../src/peer';
import { MockPeer } from './helpers/mock-peer';
import { pcpReply, startMockNatPmpRouter } from './helpers/mock-router';
import { makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
const HOST = '127.0.0.1';
let home: string;
let downloads: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-port-'));
  home = path.join(dir, 'home');
  downloads = path.join(dir, 'downloads');
  tracker = await startMockTracker([]); // lists nobody: peers can only connect to the daemon
  cleanups.push(() => tracker.close(), () => fs.rm(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function torrent(name: string): Promise<{ fixture: TorrentFixture; payload: Buffer; file: string }> {
  const payload = crypto.randomBytes(PIECE * 3 + 10);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, name);
  const file = path.join(path.dirname(home), `${name}.torrent`);
  await fs.writeFile(file, fixture.file);
  return { fixture, payload, file };
}

async function daemon(network: Partial<PeerNetworkOptions> = {}, mapPort = false): Promise<RunningDaemon> {
  const d = await startDaemonHere({
    home,
    overrides: { port: 0, dht: false, mapPort, udp: mapPort },
    network: { listen: { host: HOST }, ...network },
    handleSignals: false,
    manager: { clientOptions: { trackerRetryDelaysMs: [], peerTimeoutMs: 5000 } },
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

/** Sends a handshake for `infoHash` and resolves with whatever came back before the daemon hung up. */
function handshake(port: number, infoHash: Buffer): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ host: HOST, port }, () => socket.write(serializeHandshake(infoHash, crypto.randomBytes(20))));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
  });
}

describe('one port for every torrent', () => {
  it('gives two torrents of one daemon the peers that connect to its one port, each only its own', async () => {
    const a = await torrent('a.bin');
    const b = await torrent('b.bin');
    const paused = await torrent('paused.bin');
    const d = await daemon();
    const port = await waitFor(() => d.info().port);
    await d.manager.add({ source: a.file, outputDir: downloads });
    await d.manager.add({ source: b.file, outputDir: downloads });
    await d.manager.add({ source: paused.file, outputDir: downloads, paused: true });
    await waitFor(() => tracker.requests.length >= 2); // both are running, and accepting peers
    expect(tracker.requests.every((r) => r.includes(`&port=${port}&`))).toBe(true);

    const seeds = await Promise.all([MockPeer.start(a.fixture.torrent), MockPeer.start(b.fixture.torrent)]);
    cleanups.push(...seeds.map((s) => () => s.close()));
    await Promise.all([seeds[0]?.dial(port, a.fixture.torrent), seeds[1]?.dial(port, b.fixture.torrent)]);
    await waitFor(() => d.manager.list().filter((t) => t.state === 'done').length === 2);
    expect(await fs.readFile(path.join(downloads, 'a.bin'))).toEqual(a.payload);
    expect(await fs.readFile(path.join(downloads, 'b.bin'))).toEqual(b.payload);
    expect(seeds.map((s) => s.stats.blocksServed)).toEqual([4, 4]);

    // A paused torrent, or one the daemon doesn't have, gets no answer, while the port stays open.
    expect(await handshake(port, paused.fixture.torrent.infoHash)).toHaveLength(0);
    expect(await handshake(port, crypto.randomBytes(20))).toHaveLength(0);
    expect(d.info().port).toBe(port);
  });

  it('asks the router for one mapping, however many torrents run, and removes it on shutdown', async () => {
    const router = await startMockNatPmpRouter((r) => [pcpReply(r, { externalPort: 7123 })]);
    cleanups.push(router.close);
    const files = await Promise.all(['a.bin', 'b.bin', 'c.bin'].map(torrent));
    const d = await daemon({ mapPort: { gateway: { host: HOST, port: router.port }, ssdp: false } }, true);
    for (const { file } of files) await d.manager.add({ source: file, outputDir: downloads });
    await waitFor(() => tracker.requests.length >= 3 && d.info().externalPort);
    expect(router.requests).toHaveLength(1);
    expect(d.info()).toMatchObject({ externalPort: 7123 });
    // Every torrent tells trackers the router's port.
    const first = d.manager.resolve('1');
    await d.manager.pause(first);
    await d.manager.resume(first);
    await waitFor(() => tracker.requests.some((r) => r.includes('&port=7123&')));
    expect(router.requests).toHaveLength(1); // a torrent that stops and starts again changes nothing

    await d.shutdown();
    expect(router.requests).toHaveLength(2);
    expect(router.requests[1]?.readUInt32BE(4)).toBe(0); // lifetime 0: remove it
  });
});
