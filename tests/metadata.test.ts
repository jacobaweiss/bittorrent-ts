/** Fetching an info dictionary from peers (BEP 9), for magnet links (Story 24). */
import * as crypto from 'crypto';
import { encode } from '../src/bencode';
import { encodeMetadataReject, encodeMetadataRequest, parseMetadataMessage } from '../src/extension';
import { FetchMetadataOptions, fetchMetadata, MAX_METADATA_BYTES } from '../src/metadata';
import { PeerPool } from '../src/peer-pool';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeTorrentFile } from './helpers/swarm';

describe('ut_metadata messages', () => {
  it('round-trips requests and rejects, and splits data from its header', () => {
    expect(encodeMetadataRequest(3).toString()).toBe('d8:msg_typei0e5:piecei3ee');
    expect(parseMetadataMessage(encodeMetadataReject(2))).toEqual({ type: 'reject', piece: 2, data: Buffer.alloc(0) });
    const data = Buffer.concat([encode({ msg_type: 1, piece: 0, total_size: 5 }), Buffer.from('d3:ab')]);
    expect(parseMetadataMessage(data)).toEqual({ type: 'data', piece: 0, data: Buffer.from('d3:ab') });
  });

  it('rejects unknown types and bad piece numbers', () => {
    expect(() => parseMetadataMessage(encode({ msg_type: 9, piece: 0 }))).toThrow(/Invalid ut_metadata/);
    expect(() => parseMetadataMessage(encode({ msg_type: 0, piece: -1 }))).toThrow(/Invalid ut_metadata/);
    expect(() => parseMetadataMessage(encode({ msg_type: 0 }))).toThrow();
  });
});

describe('fetchMetadata', () => {
  // 40,000 extra bytes make the dictionary three metadata pieces long.
  const { torrent, info } = makeTorrentFile(crypto.randomBytes(40_000), 16_384, 'http://x/a', 'm.bin', {
    filler: crypto.randomBytes(40_000),
  });
  const corrupt = Buffer.from(info);
  corrupt[20_000] = (corrupt[20_000] as number) ^ 0xff;
  const peers: MockPeer[] = [];

  afterEach(async () => {
    await Promise.all(peers.splice(0).map((p) => p.close()));
  });

  async function start(...options: MockPeerOptions[]): Promise<PeerPool> {
    const pool = new PeerPool({ reconnectBaseMs: 10 });
    for (const o of options) {
      const peer = await MockPeer.start(torrent, o);
      peers.push(peer);
      pool.add([peer.address]);
    }
    return pool;
  }

  const run = (pool: PeerPool, options: Partial<FetchMetadataOptions> = {}) =>
    fetchMetadata({ infoHash: torrent.infoHash, peerId: crypto.randomBytes(20), pool, timeoutMs: 3000, ...options });

  it('downloads every piece from one peer', async () => {
    const pool = await start({ metadata: { info } });
    expect((await run(pool)).equals(info)).toBe(true);
    expect(peers[0]?.stats.metadataRequests).toEqual([0, 1, 2]);
  });

  it('rejects metadata with the wrong hash, bans its sender, and asks another peer', async () => {
    const pool = await start({ metadata: { info: corrupt } }, { metadata: { info } });
    const logs: string[] = [];
    // One connection at a time, so the bad peer is certainly asked first.
    const result = await run(pool, { maxConnections: 1, log: (m) => logs.push(m) });
    expect(result.equals(info)).toBe(true);
    expect(logs.join()).toMatch(/does not match the info hash/);
    expect(pool.stateOf((peers[0] as MockPeer).address)).toBe('banned');
  });

  it('passes over peers that cannot or will not send it', async () => {
    const pool = await start(
      {}, // no extension protocol
      { extended: [[0, encode({ m: {} })]] },
      { metadata: { info, refuse: 'reject' } },
      { metadata: { info, size: MAX_METADATA_BYTES + 1 } },
      { metadata: { info, size: info.length + 1 } }, // the last piece is shorter than promised
      { metadata: { info, refuse: 'ignore' } },
      { metadata: { info } },
    );
    const logs: string[] = [];
    const result = await run(pool, { maxConnections: 1, requestTimeoutMs: 100, log: (m) => logs.push(m) });
    expect(result.equals(info)).toBe(true);
    const log = logs.join('\n');
    for (const reason of [/does not support the extension/, /no metadata to offer/, /refused/, /too large/, /expected/, /metadata for 0.1 s|Timed out/]) {
      expect(log).toMatch(reason);
    }
    expect(peers[3]?.stats.metadataRequests).toEqual([]);
  });

  it('fails with the reason when no peer has it in time, and when none is left', async () => {
    await expect(run(await start({}), { timeoutMs: 200, onPeersLow: () => undefined })).rejects.toThrow(
      /from any peer \(none arrived for 0\.2 s\)\n.*does not support the extension protocol/,
    );
    await expect(run(new PeerPool())).rejects.toThrow(/no peer is left to ask/);
  });

  it('stops at once when aborted', async () => {
    const pool = await start({ metadata: { info, refuse: 'ignore' } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    await expect(run(pool, { signal: controller.signal })).rejects.toThrow('Download aborted');
    expect(Date.now() - started).toBeLessThan(1000);
    await expect(run(pool, { signal: controller.signal })).rejects.toThrow('Download aborted');
  });
});
