/** Pipelining, peer behavior, end-game, and peer exchange, against mock peers (Stories 17-20). */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { encode } from '../src/bencode';
import { DownloadOptions, DownloadProgress, downloadTorrent } from '../src/downloader';
import { MAX_PEX_PEERS, parseExtendedHandshake } from '../src/extension';
import { MessageId, serializeMessage } from '../src/message';
import { PeerPool } from '../src/peer-pool';
import { PeerAddress } from '../src/tracker';
import { makeTestTorrent, MockPeer, MockPeerOptions, TestTorrent } from './helpers/mock-peer';
import { compactPeers } from './helpers/swarm';

const PEER_ID = Buffer.from('-BT0001-sessiontests', 'ascii');
const BLOCK = 16384;

let dir: string;
let peers: MockPeer[] = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-'));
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

/** Downloads and checks the file is byte-for-byte right. */
async function download(
  torrent: TestTorrent,
  from: MockPeer[],
  options: Partial<DownloadOptions> = {},
): Promise<{ logs: string[]; progress: DownloadProgress[]; elapsedMs: number }> {
  const outputPath = path.join(dir, 'out.bin');
  const logs: string[] = [];
  const progress: DownloadProgress[] = [];
  const started = Date.now();
  await downloadTorrent(torrent, from.map((p) => p.address), {
    outputPath,
    peerId: PEER_ID,
    log: (m) => logs.push(m),
    onProgress: (p) => progress.push(p),
    ...options,
  });
  const elapsedMs = Date.now() - started;
  expect((await fs.readFile(outputPath)).equals(torrent.payload)).toBe(true);
  return { logs, progress, elapsedMs };
}

const unique = (requests: number[][]) => new Set(requests.map((r) => r.join(':'))).size;

describe('pipelining across pieces', () => {
  it('never drains the pipeline at a piece boundary', async () => {
    const torrent = makeTestTorrent(BLOCK * 200, BLOCK * 4); // 50 pieces
    const peer = await startPeer(torrent, { blockEveryMs: 2 });

    await download(torrent, [peer], { pipelineDepth: 16 });

    expect(peer.stats.maxOutstanding).toBe(16);
    expect(peer.stats.drained).toBe(1); // only once everything was answered
    expect(peer.stats.requests).toBe(200);
  });

  it('is at least 4x faster than 5 requests at a time on a 100 ms link', async () => {
    const torrent = makeTestTorrent(BLOCK * 256, BLOCK * 16);
    const peer = await startPeer(torrent, { latencyMs: 100 });

    const { elapsedMs } = await download(torrent, [peer]);

    // Before: 16 pieces, each ceil(16 / 5) = 4 round trips = 6.4 s.
    expect(elapsedMs).toBeLessThan(6400 / 4);
  });

  it('holds no more pieces than the pipeline needs', async () => {
    const torrent = makeTestTorrent(BLOCK * 64, BLOCK * 2); // 32 pieces
    const peer = await startPeer(torrent, { stall: true });
    const controller = new AbortController();
    const pending = download(torrent, [peer], { pipelineDepth: 8, signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await expect(pending).rejects.toThrow(/aborted/);
    expect(peer.stats.requests).toBe(8);
    expect(new Set(peer.stats.requested.map(([index]) => index)).size).toBeLessThanOrEqual(5); // 8 / 2 + 1
  });

  it('requeues every held piece when a peer disconnects, and another peer completes them', async () => {
    const torrent = makeTestTorrent(BLOCK * 6, BLOCK * 2); // 3 pieces
    const flaky = await startPeer(torrent, { stall: true, closeAfterMs: 120 });
    const backup = await startPeer(torrent, { announceAfterMs: 60 });

    await download(torrent, [flaky, backup], { endGame: false });

    expect(new Set(flaky.stats.requested.map(([index]) => index))).toEqual(new Set([0, 1, 2]));
    expect(backup.stats.blocksServed).toBe(6);
  });

  it('starts over after a choke, dropping every held piece', async () => {
    const torrent = makeTestTorrent(BLOCK * 8, BLOCK * 2);
    const peer = await startPeer(torrent, { latencyMs: 5, chokeAfterBlocks: 3, unchokeAfterMs: 50 });

    await download(torrent, [peer]);

    // Piece 0 was finished before the choke. The other 6 blocks were asked for again.
    expect(peer.stats.requests).toBe(14);
    expect(peer.stats.connections).toBe(1);
  });

  it('keeps a slow but steady peer whose queued requests take longer than the request timeout', async () => {
    const torrent = makeTestTorrent(BLOCK * 24, BLOCK * 8);
    const steady = await startPeer(torrent, { blockEveryMs: 30 }); // 8 in flight = 240 ms of queue
    await download(torrent, [steady], { requestTimeoutMs: 150 });
    expect(steady.stats.connections).toBe(1);
  });

  it('times out a request the peer skips, even while other blocks keep arriving', async () => {
    const torrent = makeTestTorrent(BLOCK * 200, BLOCK);
    const skipping = await startPeer(torrent, { stallPieces: [0], blockEveryMs: 5 });
    await expect(
      download(torrent, [skipping], { requestTimeoutMs: 100, maxConnections: 1, reconnect: { maxFailures: 1 }, peerTimeoutMs: 200, onPeersLow: () => undefined }),
    ).rejects.toThrow(/timed out after 100ms on piece 0/);
    expect(skipping.stats.blocksServed).toBeGreaterThan(5);
    expect(skipping.stats.blocksServed).toBeLessThan(199);
  });
});

describe('peer behavior', () => {
  it('sends Interested but never Unchoke, and never uploads', async () => {
    const torrent = makeTestTorrent(BLOCK * 4, BLOCK);
    const request = serializeMessage(MessageId.Request, Buffer.alloc(12));
    const cancel = serializeMessage(MessageId.Cancel, Buffer.alloc(12));
    const port = serializeMessage(MessageId.Port, Buffer.from([1, 2]));
    const unknown = serializeMessage(200, Buffer.from('whatever'));
    const peer = await startPeer(torrent, { extraMessages: [request, port, unknown, cancel] });

    await download(torrent, [peer]);

    expect(peer.stats.messageIds[0]).toBe(MessageId.Interested);
    expect(peer.stats.messageIds).not.toContain(MessageId.Unchoke);
    expect(peer.stats.messageIds).not.toContain(MessageId.Piece);
    expect(peer.stats.connections).toBe(1);
  });

  it('tells a peer with nothing left that we are not interested, then gives its slot to the next peer', async () => {
    const torrent = makeTestTorrent(BLOCK * 3, BLOCK);
    const partial = await startPeer(torrent, { pieces: [0] });
    const full = await startPeer(torrent);

    const { logs } = await download(torrent, [partial, full], { maxConnections: 1, idleTimeoutMs: 100 });

    expect(partial.stats.messageIds).toEqual([MessageId.Interested, MessageId.Request, MessageId.NotInterested]);
    expect(full.stats.blocksServed).toBe(2);
    expect(logs.some((l) => /had nothing we need for 100ms/.test(l))).toBe(true);
  });

  it('drops a silent peer and requeues its piece', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const silent = await startPeer(torrent, { stall: true });
    const backup = await startPeer(torrent);

    const { logs } = await download(torrent, [silent, backup], { maxConnections: 1, silenceTimeoutMs: 100 });

    expect(logs.some((l) => /sent nothing for 100ms/.test(l))).toBe(true);
    expect(backup.stats.blocksServed).toBe(1);
  });

  it('sends keep-alives on a quiet connection', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const slow = await startPeer(torrent, { latencyMs: 250 });
    await download(torrent, [slow], { keepAliveMs: 50 });
    expect(slow.stats.keepAlives).toBeGreaterThanOrEqual(2);
  });
});

describe('end-game', () => {
  it('finishes from a fast peer when a slow one stalls on the last pieces, and cancels the duplicates', async () => {
    const torrent = makeTestTorrent(BLOCK * 24, BLOCK * 4); // 6 pieces
    const stalled = await startPeer(torrent, { stallAfterBlocks: 2 });
    const fast = await startPeer(torrent, { announceAfterMs: 30, latencyMs: 5 });

    const { elapsedMs, progress } = await download(torrent, [stalled, fast]);

    expect(elapsedMs).toBeLessThan(3000); // not the 30 s request timeout
    // Everything the stalled peer was asked for and didn't deliver was cancelled, unless the
    // download ended first (the connection just closes then).
    expect(stalled.stats.cancelled.length).toBeGreaterThan(0);
    const asked = new Set(stalled.stats.requested.map((r) => r.join(':')));
    expect(stalled.stats.cancelled.every((r) => asked.has(r.join(':')))).toBe(true);
    // No piece counted twice.
    expect(progress.at(-1)).toMatchObject({ completedPieces: 6, downloadedBytes: BLOCK * 24 });
    expect(Math.max(...progress.map((p) => p.downloadedBytes))).toBe(BLOCK * 24);
  });

  it('writes a piece once when two peers deliver it at the same time', async () => {
    const torrent = makeTestTorrent(BLOCK * 2, BLOCK * 2); // a single piece, so both download it
    const a = await startPeer(torrent, { latencyMs: 40 });
    const b = await startPeer(torrent, { latencyMs: 40 });

    const { progress } = await download(torrent, [a, b]);

    expect(a.stats.requests + b.stats.requests).toBe(4);
    expect(progress.filter((p) => p.completedPieces === 1 && p.activePeers === 2).length).toBeLessThanOrEqual(1);
    expect(progress.at(-1)).toMatchObject({ completedPieces: 1, downloadedBytes: BLOCK * 2 });
  });

  it('makes no duplicate requests while pieces are queued', async () => {
    const torrent = makeTestTorrent(BLOCK * 400, BLOCK);
    const swarm = [await startPeer(torrent, { latencyMs: 10 }), await startPeer(torrent, { latencyMs: 10 })];
    const controller = new AbortController();

    await expect(
      download(torrent, swarm, {
        pipelineDepth: 8,
        signal: controller.signal,
        onProgress: (p) => p.completedPieces >= 200 && controller.abort(),
      }),
    ).rejects.toThrow(/aborted/);

    const all = swarm.flatMap((p) => p.stats.requested);
    expect(all.length).toBeGreaterThan(200);
    expect(unique(all)).toBe(all.length);
    expect(swarm.flatMap((p) => p.stats.cancelled)).toEqual([]);
  });
});

describe('extension protocol and peer exchange', () => {
  const handshake = (extra: Record<string, unknown> = {}): [number, Buffer] => [
    0,
    encode({ m: { ut_pex: 1, ut_metadata: 2 }, v: 'Mock\u001b[31m 1.0', ...extra }),
  ];
  const pex = (addresses: PeerAddress[], extra: Record<string, unknown> = {}): [number, Buffer] => [
    1,
    encode({ added: compactPeers(addresses), 'added.f': Buffer.alloc(addresses.length), dropped: '', ...extra }),
  ];

  it('finds a second peer through the first, which is all the tracker gave', async () => {
    const torrent = makeTestTorrent(BLOCK * 4, BLOCK);
    const hidden = await startPeer(torrent, { pieces: [2, 3] });
    const known = await startPeer(torrent, { pieces: [0, 1], extended: [handshake(), pex([hidden.address])] });

    const { logs } = await download(torrent, [known]);

    expect(hidden.stats.blocksServed).toBe(2);
    const sent = known.stats.extended[0] as Buffer;
    expect(sent[0]).toBe(0);
    expect(parseExtendedHandshake(sent.subarray(1))).toEqual({
      extensions: new Map([['ut_pex', 1]]),
      reqq: 64,
      version: 'bittorrent-ts 1.0.0',
    });
    expect(known.stats.extended).toHaveLength(1); // we never send PEX ourselves
    expect(logs).toContainEqual(expect.stringMatching(/is Mock\[31m 1\.0 \(extensions: ut_metadata, ut_pex\)/));
    expect(logs).toContainEqual('Peer exchange returned 1 peer (1 new or retried)');
  });

  it('sets the extension bit, but sends an extended handshake only to peers that set it too', async () => {
    const torrent = makeTestTorrent(BLOCK, BLOCK);
    const plain = await startPeer(torrent);
    await download(torrent, [plain]);
    expect(plain.stats.reserved?.[5]).toBe(0x10);
    expect(plain.stats.extended).toEqual([]);
  });

  it('respects the number of requests the peer allows', async () => {
    const torrent = makeTestTorrent(BLOCK * 60, BLOCK * 4);
    const peer = await startPeer(torrent, { latencyMs: 5, extended: [handshake({ reqq: 3 })] });
    await download(torrent, [peer]);
    // The mock answers our extended handshake before it unchokes us, so its limit is known in time.
    expect(peer.stats.maxOutstanding).toBe(3);
  });

  it('survives malformed, oversized, and too-frequent extension messages', async () => {
    const torrent = makeTestTorrent(BLOCK * 4, BLOCK);
    const fake = (n: number, octet: number) =>
      Array.from({ length: n }, (_, i) => ({ ip: `10.${octet}.${i >> 8}.${i & 0xff}`, port: 6881 }));
    const pool = new PeerPool();
    const peer = await startPeer(torrent, {
      latencyMs: 20,
      extended: [
        [0, Buffer.from('d1:m')],
        [0, encode(['not a dictionary'])],
        [77, Buffer.from('unknown extension')],
        pex(fake(MAX_PEX_PEERS + 100, 1)),
        pex(fake(50, 2)), // sooner than a minute after the last one
        [1, Buffer.from('garbage')],
      ],
    });

    const { logs } = await download(torrent, [peer], { pool, maxConnections: 1 });

    expect(peer.stats.connections).toBe(1);
    expect(pool.size).toBe(1 + MAX_PEX_PEERS);
    expect(pool.stateOf({ ip: '10.2.0.1', port: 6881 })).toBeUndefined();
    expect(logs.filter((l) => l.includes('malformed extension message'))).toHaveLength(1);
  });

  it('does not offer or accept PEX when it is turned off', async () => {
    const torrent = makeTestTorrent(BLOCK * 2, BLOCK);
    const pool = new PeerPool();
    const peer = await startPeer(torrent, { extended: [handshake(), pex([{ ip: '10.0.0.1', port: 1 }])] });
    await download(torrent, [peer], { pool, pex: false });
    expect(pool.size).toBe(1);
    expect(parseExtendedHandshake((peer.stats.extended[0] as Buffer).subarray(1)).extensions.size).toBe(0);
  });
});
