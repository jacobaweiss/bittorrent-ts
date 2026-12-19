import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DownloadOptions, DownloadProgress, downloadTorrent } from '../src/downloader';
import { PeerPool } from '../src/peer-pool';
import { DEFAULT_PIPELINE_DEPTH } from '../src/peer-session';
import { PART_SUFFIX } from '../src/piece-writer';
import { PeerAddress } from '../src/tracker';
import { makeTestTorrent, MockPeer, MockPeerOptions, TestTorrent } from './helpers/mock-peer';

const PEER_ID = Buffer.from('-BT0001-downloadtest', 'ascii');

describe('downloadTorrent', () => {
  let dir: string;
  let peers: MockPeer[] = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'downloader-'));
  });

  afterEach(async () => {
    await Promise.all(peers.map((p) => p.close()));
    peers = [];
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function startPeer(torrent: TestTorrent, options: MockPeerOptions = {}): Promise<MockPeer> {
    const peer = await MockPeer.start(torrent, options);
    peers.push(peer);
    return peer;
  }

  async function download(
    torrent: TestTorrent,
    addresses: PeerAddress[],
    options: Partial<DownloadOptions> = {},
  ): Promise<{ output: Buffer; logs: string[]; progress: DownloadProgress[] }> {
    const outputPath = path.join(dir, 'out.bin');
    const logs: string[] = [];
    const progress: DownloadProgress[] = [];
    await downloadTorrent(torrent, addresses, {
      outputPath,
      peerId: PEER_ID,
      log: (m) => logs.push(m),
      onProgress: (p) => progress.push(p),
      ...options,
    });
    return { output: await fs.readFile(outputPath), logs, progress };
  }

  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false,
    );

  it('downloads from one peer with a short final piece and final block', async () => {
    // 3 pieces: 40000, 40000, 20000 bytes; each piece has a short final block.
    const torrent = makeTestTorrent(100000, 40000);
    const peer = await startPeer(torrent);

    const { output, progress } = await download(torrent, [peer.address]);

    expect(output.equals(torrent.payload)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ completedPieces: 3, totalPieces: 3, downloadedBytes: 100000 });
    expect(await exists(path.join(dir, 'out.bin' + PART_SUFFIX))).toBe(false);
  });

  it.each([
    ['smaller than one piece', 1000, 262144],
    ['an exact multiple of the piece length', 65536, 32768],
    ['exactly one block', 16384, 16384],
  ])('handles a total length %s', async (_name, length, pieceLength) => {
    const torrent = makeTestTorrent(length, pieceLength);
    const peer = await startPeer(torrent);
    const { output } = await download(torrent, [peer.address]);
    expect(output.equals(torrent.payload)).toBe(true);
  });

  it(`grows the pipeline to ${DEFAULT_PIPELINE_DEPTH} requests in flight, never more`, async () => {
    const blocks = 300;
    const torrent = makeTestTorrent(16384 * blocks, 16384 * blocks); // one piece
    const peer = await startPeer(torrent, { latencyMs: 20 });

    const { output } = await download(torrent, [peer.address]);

    expect(output.equals(torrent.payload)).toBe(true);
    expect(peer.stats.maxOutstanding).toBe(DEFAULT_PIPELINE_DEPTH);
    expect(peer.stats.requests).toBe(blocks);
  });

  it('combines peers that each have only some pieces', async () => {
    const torrent = makeTestTorrent(100000, 16384); // 7 pieces
    const even = await startPeer(torrent, { pieces: [0, 2, 4, 6] });
    const odd = await startPeer(torrent, { pieces: [1, 3, 5] });

    const { output } = await download(torrent, [even.address, odd.address]);

    expect(output.equals(torrent.payload)).toBe(true);
    expect(even.stats.blocksServed).toBeGreaterThan(0);
    expect(odd.stats.blocksServed).toBeGreaterThan(0);
  });

  it('waits for Have announcements from a peer that sent no Bitfield', async () => {
    const torrent = makeTestTorrent(50000, 16384);
    const peer = await startPeer(torrent, { announceAfterMs: 50 });
    const { output } = await download(torrent, [peer.address]);
    expect(output.equals(torrent.payload)).toBe(true);
  });

  it('requeues a piece when its peer disconnects mid-piece, for an idle peer to finish', async () => {
    // One 4-block piece. The flaky peer gets it first (the other announces late)
    // and disconnects after 2 blocks, by which time the other peer is idle and waiting.
    const torrent = makeTestTorrent(16384 * 4, 16384 * 4);
    const flaky = await startPeer(torrent, { closeAfterBlocks: 2, batchMs: 100 });
    const backup = await startPeer(torrent, { announceAfterMs: 30 });

    const { output, logs } = await download(torrent, [flaky.address, backup.address], { endGame: false });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(flaky.stats.blocksServed).toBe(2);
    expect(backup.stats.blocksServed).toBe(2); // only the missing blocks
    expect(logs.some((l) => l.includes(`127.0.0.1:${flaky.port}`))).toBe(true);
  });

  it('never hands a requeued piece to a worker whose peer died while it was waiting', async () => {
    // flaky takes the only piece; idle announces it has the piece and waits,
    // then disconnects while still waiting. When flaky fails, the requeued
    // piece must reach late, not idle's abandoned wait.
    const torrent = makeTestTorrent(16384 * 4, 16384 * 4);
    const flaky = await startPeer(torrent, { closeAfterBlocks: 2, batchMs: 150 });
    const idle = await startPeer(torrent, { announceAfterMs: 20, closeAfterMs: 60 });
    const late = await startPeer(torrent, { announceAfterMs: 400 });

    const { output } = await download(torrent, [flaky.address, idle.address, late.address], {
      endGame: false,
    });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(idle.stats.blocksServed).toBe(0);
    expect(late.stats.blocksServed).toBe(2);
  });

  it('requeues a piece when its peer chokes mid-piece', async () => {
    const torrent = makeTestTorrent(16384 * 4, 16384 * 4);
    const choker = await startPeer(torrent, { chokeAfterBlocks: 1, batchMs: 50 });
    const backup = await startPeer(torrent, { announceAfterMs: 20 });

    const { output } = await download(torrent, [choker.address, backup.address], { endGame: false });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(choker.stats.blocksServed).toBe(1);
    expect(backup.stats.requested.map(([, begin]) => begin)).toEqual([16384, 32768, 49152]); // only the missing blocks
  });

  it('requeues a piece when its peer stalls past the request timeout', async () => {
    const torrent = makeTestTorrent(30000, 16384);
    const staller = await startPeer(torrent, { stall: true });
    const backup = await startPeer(torrent, { announceAfterMs: 20 });

    const { output, logs } = await download(torrent, [staller.address, backup.address], {
      requestTimeoutMs: 150,
      endGame: false,
    });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(logs.some((l) => /timed out after 150ms/.test(l))).toBe(true);
  });

  it('rejects corrupt pieces and gets them from another peer', async () => {
    const torrent = makeTestTorrent(16384 * 3, 16384); // 3 pieces
    const liar = await startPeer(torrent, { corruptPieces: [0, 1, 2] });
    const honest = await startPeer(torrent, { announceAfterMs: 100 });

    const { output, logs } = await download(torrent, [liar.address, honest.address]);

    expect(output.equals(torrent.payload)).toBe(true);
    expect(logs.filter((l) => l.includes('failed SHA-1 verification')).length).toBeGreaterThan(0);
    expect(logs.some((l) => /sent 3 corrupt pieces/.test(l))).toBe(true);
  });

  it('gives up on a peer that never unchokes', async () => {
    const torrent = makeTestTorrent(1000, 1000);
    const shy = await startPeer(torrent, { unchoke: false });
    const backup = await startPeer(torrent, { announceAfterMs: 20 });

    const { output } = await download(torrent, [shy.address, backup.address], { unchokeTimeoutMs: 100 });
    expect(output.equals(torrent.payload)).toBe(true);
  });

  it('tries further peers when connections fail, respecting maxConnections', async () => {
    const torrent = makeTestTorrent(20000, 16384);
    const dead = await startPeer(torrent);
    const deadAddress = dead.address;
    await dead.close();
    peers = peers.filter((p) => p !== dead);
    const good = await startPeer(torrent);

    const { output, progress } = await download(torrent, [deadAddress, good.address, good.address], {
      maxConnections: 1,
    });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(good.stats.connections).toBe(1); // duplicate address de-duplicated
    expect(Math.max(...progress.map((p) => p.activePeers))).toBe(1);
  });

  it('retries a failing peer with backoff, then fails clearly, leaving no partial file', async () => {
    const torrent = makeTestTorrent(16384 * 4, 16384 * 4);
    const peer = await startPeer(torrent, { closeAfterBlocks: 1 });
    const outputPath = path.join(dir, 'out.bin');

    await expect(
      downloadTorrent(torrent, [peer.address], {
        outputPath,
        peerId: PEER_ID,
        reconnect: { reconnectBaseMs: 10, maxFailures: 3 },
      }),
    ).rejects.toThrow(/All peers disconnected with 1 of 1 pieces remaining/);
    expect(peer.stats.connections).toBe(3);
    expect(await exists(outputPath)).toBe(false);
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);
  });

  it('reconnects to a peer that dropped the connection and finishes the download', async () => {
    const torrent = makeTestTorrent(16384 * 6, 16384); // 6 one-block pieces
    const peer = await startPeer(torrent, { closeAfterBlocks: 2 });

    const { output } = await download(torrent, [peer.address], { reconnect: { reconnectBaseMs: 20 } });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(peer.stats.connections).toBeGreaterThanOrEqual(3);
  });

  it('uses peers added to the pool during the download', async () => {
    const torrent = makeTestTorrent(16384 * 4, 16384);
    const first = await startPeer(torrent, { closeAfterBlocks: 1 });
    const second = await startPeer(torrent);
    const pool = new PeerPool(); // default 15 s reconnect delay: the first peer won't be back in time
    let lowCalls = 0;

    const { output } = await download(torrent, [first.address], {
      pool,
      onPeersLow: () => {
        lowCalls += 1;
        // Like a tracker re-announce that returns a new peer, after the first has gone.
        setTimeout(() => pool.add([second.address]), 200);
      },
    });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(lowCalls).toBe(1); // called when the count fell below the threshold, not on every event
    expect(first.stats.connections).toBe(1);
    expect(second.stats.blocksServed).toBe(3);
  });

  it('waits for new peers while it can get more, then fails after the peer timeout', async () => {
    const torrent = makeTestTorrent(16384, 16384);
    const dead = await startPeer(torrent);
    const deadAddress = dead.address;
    await dead.close();
    peers = peers.filter((p) => p !== dead);
    const started = Date.now();

    await expect(
      download(torrent, [deadAddress], {
        reconnect: { maxFailures: 1 },
        onPeersLow: () => undefined, // a source that never finds anyone
        peerTimeoutMs: 300,
      }),
    ).rejects.toThrow(/All peers disconnected with 1 of 1 pieces remaining \(no peer connected for 0\.3 s\)/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });

  it('downloads from an IPv6 peer', async () => {
    const torrent = makeTestTorrent(40000, 16384);
    let peer: MockPeer;
    try {
      peer = await startPeer(torrent, { host: '::1' });
    } catch {
      console.warn('Skipping IPv6 test: cannot listen on ::1');
      return;
    }
    const logs: string[] = [];
    const { output } = await download(torrent, [peer.address], { log: (m) => logs.push(m) });
    expect(output.equals(torrent.payload)).toBe(true);
    expect(peer.address.ip).toBe('::1');
  });

  it('never retries a peer that sent corrupt data', async () => {
    const torrent = makeTestTorrent(16384 * 4, 16384);
    const corrupt = await startPeer(torrent, { corruptPieces: [0, 1, 2, 3] });
    const good = await startPeer(torrent, { announceAfterMs: 300 });

    const { output } = await download(torrent, [corrupt.address, good.address], {
      reconnect: { reconnectBaseMs: 5 },
    });

    expect(output.equals(torrent.payload)).toBe(true);
    expect(corrupt.stats.connections).toBe(1);
  });

  it('fails clearly with no peers', async () => {
    const torrent = makeTestTorrent(100, 100);
    await expect(
      downloadTorrent(torrent, [], { outputPath: path.join(dir, 'x'), peerId: PEER_ID }),
    ).rejects.toThrow(/All peers disconnected.*\(no peers\)/);
  });

  it('aborts promptly, closing connections and removing the partial file', async () => {
    const torrent = makeTestTorrent(16384 * 2, 16384);
    const peer = await startPeer(torrent, { stall: true });
    const outputPath = path.join(dir, 'out.bin');
    const controller = new AbortController();

    const pending = downloadTorrent(torrent, [peer.address], {
      outputPath,
      peerId: PEER_ID,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);

    const started = Date.now();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);
  });

  it('rejects immediately when already aborted', async () => {
    const torrent = makeTestTorrent(100, 100);
    await expect(
      downloadTorrent(torrent, [], {
        outputPath: path.join(dir, 'x'),
        peerId: PEER_ID,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow(/aborted/);
  });

  it('downloads a larger torrent concurrently from several peers', async () => {
    const torrent = makeTestTorrent(1024 * 1024 + 123, 65536); // 17 pieces
    const swarm = await Promise.all([0, 1, 2].map(() => startPeer(torrent)));

    const { output } = await download(
      torrent,
      swarm.map((p) => p.address),
    );

    const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    expect(sha256(output)).toBe(sha256(torrent.payload));
    expect(swarm.filter((p) => p.stats.blocksServed > 0).length).toBeGreaterThan(1);
  });
});
