/** Incoming connections (Story 22). */
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { DownloadOptions, downloadTorrent } from '../src/downloader';
import { MessageId } from '../src/message';
import { serializeHandshake } from '../src/peer';
import { PeerListener, PeerListenerOptions } from '../src/peer-listener';
import { PeerPool } from '../src/peer-pool';
import { makeTestTorrent, MockPeer, TestTorrent } from './helpers/mock-peer';

const PEER_ID = Buffer.from('-BT0001-listenertest', 'ascii');
const OTHER_ID = Buffer.from('-MK0001-remoteremote', 'ascii');
const BLOCK = 16384;
const HOST = '127.0.0.1';

let dir: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'listener-'));
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  await fs.rm(dir, { recursive: true, force: true });
});

async function listen(torrent: TestTorrent, options: Partial<PeerListenerOptions> = {}): Promise<PeerListener> {
  const listener = await PeerListener.open({
    port: 0,
    host: HOST,
    infoHash: torrent.infoHash,
    peerId: PEER_ID,
    numPieces: torrent.pieceHashes.length,
    ...options,
  });
  cleanups.push(() => listener.close());
  return listener;
}

async function mockPeer(torrent: TestTorrent, options: Parameters<typeof MockPeer.start>[1] = {}): Promise<MockPeer> {
  const peer = await MockPeer.start(torrent, options);
  cleanups.push(() => peer.close());
  return peer;
}

async function download(torrent: TestTorrent, incoming: PeerListener, options: Partial<DownloadOptions> = {}) {
  const outputPath = path.join(dir, 'out.bin');
  await downloadTorrent(torrent, [], { outputPath, peerId: PEER_ID, incoming, ...options });
  expect((await fs.readFile(outputPath)).equals(torrent.payload)).toBe(true);
}

/** Opens a raw connection, sends `bytes`, and resolves with what came back before the listener closed it. */
function exchange(port: number, bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ host: HOST, port }, () => socket.write(bytes));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
  });
}

describe('PeerListener', () => {
  it('downloads everything from a peer that only connects to us', async () => {
    const torrent = makeTestTorrent(BLOCK * 10, BLOCK * 2);
    const listener = await listen(torrent);
    const peer = await mockPeer(torrent, { extended: [] });
    let mostPeers = 0;

    void peer.dial(listener.port, torrent, { extended: [] });
    await download(torrent, listener, { onProgress: (p) => (mostPeers = Math.max(mostPeers, p.activePeers)) });

    expect(peer.stats.connections).toBe(1);
    expect(peer.stats.blocksServed).toBe(10);
    expect(mostPeers).toBe(1);
    expect((peer.stats.extended[0] as Buffer).toString('latin1')).toContain(`1:pi${listener.port}e`);
  });

  it('keeps a peer that connects before the download starts', async () => {
    const torrent = makeTestTorrent(BLOCK * 2, BLOCK);
    const listener = await listen(torrent);
    const peer = await mockPeer(torrent);
    void peer.dial(listener.port, torrent);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await download(torrent, listener);
    expect(peer.stats.blocksServed).toBe(2);
  });

  it('closes a connection for another torrent without answering', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const logs: string[] = [];
    const listener = await listen(torrent, { log: (m) => logs.push(m) });
    const reply = await exchange(listener.port, serializeHandshake(Buffer.alloc(20, 7), OTHER_ID));
    expect(reply).toHaveLength(0);
    expect(logs[0]).toMatch(/Incoming peer rejected: Handshake info_hash mismatch/);
  });

  it('closes a connection that never sends a handshake, or that is our own', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const listener = await listen(torrent, { handshakeTimeoutMs: 50 });
    expect(await exchange(listener.port, Buffer.from([19]))).toHaveLength(0);
    expect(await exchange(listener.port, serializeHandshake(torrent.infoHash, PEER_ID))).toHaveLength(0);
  });

  it('drops a second connection from a peer that is already connected', async () => {
    const torrent = makeTestTorrent(BLOCK * 4, BLOCK);
    const listener = await listen(torrent);
    const peer = await mockPeer(torrent, { peerId: OTHER_ID, latencyMs: 100 });
    const logs: string[] = [];
    const done = download(torrent, listener, {
      pool: new PeerPool(),
      log: (m) => logs.push(m),
      onPeersLow: () => undefined,
    });
    const first = peer.dial(listener.port, torrent, { peerId: OTHER_ID, latencyMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await peer.dial(listener.port, torrent, { peerId: OTHER_ID }); // closed straight away
    expect(logs.some((l) => /\(incoming\): already connected to this peer/.test(l))).toBe(true);
    await done;
    await first;
    expect(peer.stats.blocksServed).toBe(4);
  });

  it('refuses peers beyond the connection limit and from banned addresses', async () => {
    const torrent = makeTestTorrent(BLOCK * 2, BLOCK);
    const listener = await listen(torrent);
    const slow = await mockPeer(torrent, { latencyMs: 150 });
    const extra = await mockPeer(torrent);
    const pool = new PeerPool();
    const done = download(torrent, listener, { pool, maxConnections: 1 });
    void slow.dial(listener.port, torrent, { latencyMs: 150 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await extra.dial(listener.port, torrent);
    await done;
    expect(extra.stats.messageIds).not.toContain(MessageId.Interested);

    const again = await listen(torrent);
    const controller = new AbortController();
    const banned = new PeerPool();
    banned.banIp(HOST);
    const pending = download(torrent, again, { pool: banned, signal: controller.signal });
    await extra.dial(again.port, torrent);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(extra.stats.messageIds).not.toContain(MessageId.Interested);
  });

  it('falls back to the next free port', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const first = await listen(torrent);
    const second = await listen(torrent, { port: first.port });
    expect(second.port).toBeGreaterThan(first.port);
    expect(second.port).toBeLessThanOrEqual(first.port + 10);
  });

  it('close() ends handshakes in progress and waiting connections', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const listener = await listen(torrent);
    const peer = await mockPeer(torrent);
    const waiting = peer.dial(listener.port, torrent);
    const halfway = exchange(listener.port, Buffer.from([19]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await listener.close();
    await Promise.all([waiting, halfway]);
  });
});
