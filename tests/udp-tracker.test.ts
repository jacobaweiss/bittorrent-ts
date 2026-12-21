/** UDP trackers (Story 23), against a mock tracker on this machine. */
import * as os from 'os';
import { Announcer } from '../src/announcer';
import { announce, AnnounceOptions, MAX_ANNOUNCE_INTERVAL, requestPeers } from '../src/tracker';
import { udpAnnounce } from '../src/udp-tracker';
import { MockUdpTracker, MockUdpTrackerOptions, startMockUdpTracker, udpReply } from './helpers/mock-udp-tracker';
import { compactPeers, startMockTracker } from './helpers/swarm';

const PEER_ID = Buffer.from('-BT0001-udptrackerxx', 'ascii');
const TORRENT = { infoHash: Buffer.alloc(20, 0xab), length: 5_000_000_000 };
const A = { ip: '10.0.0.1', port: 1001 };
const B = { ip: '10.0.0.2', port: 1002 };

const openSockets = () => process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap').length;
const hasIPv6 = Object.values(os.networkInterfaces()).some((list) => list?.some((i) => i.address === '::1'));

describe('UDP trackers', () => {
  const trackers: MockUdpTracker[] = [];

  afterEach(async () => {
    await Promise.all(trackers.splice(0).map((t) => t.close()));
    // Node lists a closed socket for another turn or two of the event loop.
    for (let i = 0; i < 20 && openSockets() > 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(openSockets()).toBe(0); // every announce closed its socket
  });

  async function tracker(options: MockUdpTrackerOptions = {}): Promise<MockUdpTracker> {
    const t = await startMockUdpTracker({ peers: () => compactPeers([A, B]), ...options });
    trackers.push(t);
    return t;
  }

  const send = (t: { announceUrl: string }, options: AnnounceOptions = {}) =>
    announce(TORRENT, PEER_ID, t.announceUrl, 6999, { retryDelaysMs: [], timeoutMs: 1000, ...options });

  it('connects, then announces with every field in place', async () => {
    const t = await tracker({ interval: 900, leechers: 4, seeders: 9 });
    await expect(send(t, { event: 'started', downloaded: 7, uploaded: 3, left: 4_999_999_993 })).resolves.toEqual({
      interval: 900,
      seeders: 9,
      leechers: 4,
      peers: [A, B],
    });
    expect(t.connects).toHaveLength(1);
    expect(t.announces).toHaveLength(1);
    expect(t.announces[0]).toMatchObject({
      infoHash: TORRENT.infoHash,
      peerId: PEER_ID,
      downloaded: 7,
      uploaded: 3,
      left: 4_999_999_993, // needs more than 32 bits
      event: 2,
      numwant: 50,
      port: 6999,
    });
  });

  it('sends each event code and the same key every time', async () => {
    const t = await tracker();
    await send(t);
    await send(t, { event: 'completed' });
    await send(t, { event: 'stopped', numwant: 0 });
    expect(t.announces.map((a) => a.event)).toEqual([0, 1, 3]);
    expect(t.announces[2]?.numwant).toBe(0);
    expect(t.announces[0]?.left).toBe(TORRENT.length);
    expect(new Set(t.announces.map((a) => a.key)).size).toBe(1);
  });

  it('sends lost connects and announces again', async () => {
    // Packets 0 and 2 are lost: the first connect and the first announce.
    const t = await tracker({ respond: (_p, n) => (n === 0 || n === 2 ? [] : undefined) });
    const result = await send(t, { timeoutMs: 1400 });
    expect(result.peers).toEqual([A, B]);
    expect(t.connects).toHaveLength(2);
    expect(t.announces).toHaveLength(2);
  });

  it('ignores malformed and mismatched packets, and uses the right one', async () => {
    const t = await tracker({
      respond: (packet, _n, normal) => {
        const wrongTransaction = Buffer.from(normal);
        wrongTransaction[4] = (wrongTransaction[4] as number) ^ 0xff;
        const otherAction = udpReply(packet, normal.readUInt32BE(0) === 0 ? 1 : 0, Buffer.alloc(18));
        return [Buffer.alloc(0), Buffer.alloc(3), wrongTransaction, otherAction, normal.subarray(0, normal.length - 1), normal];
      },
    });
    await expect(send(t)).resolves.toMatchObject({ peers: [A, B] });
    expect(t.connects).toHaveLength(1);
  });

  it('gets a new connection id when the old one expires', async () => {
    let announcesSeen = 0;
    const t = await tracker({
      respond: (packet) => (packet.length === 98 && (announcesSeen += 1) === 1 ? [] : undefined),
    });
    const request = { ...TORRENT, peerId: PEER_ID, port: 1, uploaded: 0, downloaded: 0, left: 0, numwant: 1 };
    // The next send would be after 1 s, but the id is only good for 50 ms.
    const response = await udpAnnounce(t.announceUrl, request, { timeoutMs: 7000, connectionLifetimeMs: 50 });
    expect(response.peers).toHaveLength(12);
    expect(t.connects).toHaveLength(2);
  });

  it("passes on the tracker's error message without retrying", async () => {
    const t = await tracker({
      respond: (packet) => (packet.length === 98 ? [udpReply(packet, 3, Buffer.from('not registered\0'))] : undefined),
    });
    await expect(send(t, { retryDelaysMs: [1, 1] })).rejects.toThrow(/^Tracker returned failure: not registered$/);
    expect(t.connects).toHaveLength(1);
  });

  it('times out after several sends, without the retries an HTTP tracker gets', async () => {
    const t = await tracker({ respond: () => [] });
    await expect(send(t, { timeoutMs: 350, retryDelaysMs: [1, 1] })).rejects.toThrow(/^request timed out$/);
    expect(t.connects).toHaveLength(3);
  });

  it('stops at once when aborted', async () => {
    const t = await tracker({ respond: () => [] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    await expect(send(t, { timeoutMs: 10_000, signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(1000);
    await expect(send(t, { signal: controller.signal })).rejects.toThrow(/aborted/);
  });

  it('rejects a URL without a port', async () => {
    await expect(send({ announceUrl: 'udp://127.0.0.1/announce' })).rejects.toThrow(/needs a host and a port/);
  });

  it('handles an interval of 0 and an absurdly long one', async () => {
    expect((await send(await tracker({ interval: 0 }))).interval).toBe(1800);
    expect((await send(await tracker({ interval: 0xffffffff }))).interval).toBe(MAX_ANNOUNCE_INTERVAL);
  });

  (hasIPv6 ? it : it.skip)('reads IPv6 peers from a tracker reached over IPv6', async () => {
    const peer = Buffer.alloc(18);
    Buffer.from('20010db8000000000000000000000001', 'hex').copy(peer);
    peer.writeUInt16BE(6881, 16);
    const t = await tracker({ host: '::1', peers: () => peer });
    expect((await send(t)).peers).toEqual([{ ip: '2001:db8::1', port: 6881 }]);
  });

  it('merges peers with those of HTTP trackers', async () => {
    const udp = await tracker({ peers: () => compactPeers([A]) });
    const http = await startMockTracker([A, B]);
    try {
      const torrent = { ...TORRENT, announce: udp.announceUrl, announceList: [[http.announceUrl]] };
      expect((await requestPeers(torrent, PEER_ID)).peers).toEqual([A, B]);
    } finally {
      await http.close();
    }
  });

  it('works with the Announcer: started first, then regular announces, then stopped', async () => {
    const t = await tracker();
    const announcer = new Announcer({ ...TORRENT, announce: t.announceUrl }, PEER_ID, {
      stats: () => ({ downloaded: 0, left: 1 }),
      minAnnounceGapMs: 20,
      wantMorePeers: () => true,
    });
    await expect(announcer.start()).resolves.toEqual([A, B]);
    while (t.announces.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    await announcer.stop('stopped');
    expect(t.announces.slice(0, 2).map((a) => a.event)).toEqual([2, 0]);
    expect(t.announces.at(-1)?.event).toBe(3);
  });
});
