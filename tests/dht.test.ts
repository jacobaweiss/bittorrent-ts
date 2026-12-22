import * as dgram from 'dgram';
import * as os from 'os';
import { encode } from '../src/bencode';
import { DhtClient, DhtNode, DhtPeerFinder, MAX_LOOKUP_PEERS, MAX_LOOKUP_QUERIES, parseHostPort } from '../src/dht';
import { PeerAddress } from '../src/tracker';
import { compactNodes, MockDhtNode, MockDhtNodeOptions, startMockDhtNode } from './helpers/mock-dht';
import { compactPeers } from './helpers/swarm';

const INFO_HASH = Buffer.alloc(20, 0xaa);
/** An id that shares its first `n` bytes with the info hash: more shared bytes means closer. */
const idAt = (n: number, filler: number) => Buffer.concat([INFO_HASH.subarray(0, n), Buffer.alloc(20 - n, filler)]);
const PEER_A = { ip: '203.0.113.5', port: 6881 };
const PEER_B = { ip: '203.0.113.6', port: 51413 };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function node(options: MockDhtNodeOptions = {}): Promise<MockDhtNode> {
  const started = await startMockDhtNode(options);
  cleanups.push(() => started.close());
  return started;
}

async function client(bootstrap: Array<{ port: number }>, queryTimeoutMs = 200): Promise<DhtClient> {
  const dht = await DhtClient.open({ bootstrap: bootstrap.map((b) => `127.0.0.1:${b.port}`), queryTimeoutMs });
  cleanups.push(() => dht.close());
  return dht;
}

async function lookup(dht: DhtClient) {
  const found: PeerAddress[] = [];
  const result = await dht.lookup(INFO_HASH, (peers) => found.push(...peers));
  return { found, ...result };
}

describe('parseHostPort', () => {
  it('parses names, IPv4, and bracketed IPv6', () => {
    expect(parseHostPort('router.bittorrent.com:6881')).toEqual({ host: 'router.bittorrent.com', port: 6881 });
    expect(parseHostPort('[::1]:80')).toEqual({ host: '::1', port: 80 });
  });
  it.each(['host', 'host:', ':1', 'host:0', 'host:65536', 'a b:1', '::1:80'])('rejects %j', (value) => {
    expect(() => parseHostPort(value)).toThrow(/expected <host>:<port>/);
  });
});

describe('DhtClient.lookup', () => {
  it('walks from one bootstrap node to the closest node, which stores the peers', async () => {
    const closest = await node({ id: idAt(8, 1), values: [compactPeers([PEER_A]), compactPeers([PEER_B])] });
    const closer = await node({ id: idAt(4, 2), nodes: [closest] });
    const dead = await node({ id: idAt(5, 9), silent: true });
    const far = await node({ id: idAt(1, 3), nodes: [closer, dead] });
    const bootstrap = await node({ id: idAt(0, 4), nodes: [far] });

    const { found, peers, answered } = await lookup(await client([bootstrap]));

    expect(found).toEqual([PEER_A, PEER_B]);
    expect({ peers, answered }).toEqual({ peers: 2, answered: 5 }); // the bootstrap node answers twice
    expect(dead.queries).toHaveLength(1);

    // Read-only, as BEP 43 asks.
    expect(String(bootstrap.queries[0]?.['q'])).toBe('find_node');
    const query = closest.queries[0] as Record<string, any>;
    expect(String(query['q'])).toBe('get_peers');
    expect(query['ro']).toBe(1);
    expect(query['t']).toHaveLength(2);
    expect(query['a'].info_hash).toEqual(INFO_HASH);
    expect(query['a'].id).toHaveLength(20);
  });

  it('reads IPv6 peers and skips bad values', async () => {
    const v6 = Buffer.concat([Buffer.from('20010db8000000000000000000000001', 'hex'), Buffer.from([0x1a, 0xe1])]);
    const only = await node({ values: [v6, Buffer.alloc(5), Buffer.alloc(6), compactPeers([PEER_A]), compactPeers([PEER_A])] });
    const { found } = await lookup(await client([only]));
    expect(found).toEqual([{ ip: '2001:db8::1', port: 6881 }, PEER_A]);
  });

  it('starts a second lookup from the nodes that answered the first', async () => {
    const others = await Promise.all(Array.from({ length: 8 }, (_, i) => node({ id: idAt(2, i + 1) })));
    const bootstrap = await node({ id: idAt(0, 4), nodes: others });
    const dht = await client([bootstrap]);
    await lookup(dht);
    const before = bootstrap.queries.length;
    await lookup(dht);
    expect(bootstrap.queries.length).toBe(before);
    expect(others[0]?.queries).toHaveLength(2);
  });

  it('reports when nobody answers', async () => {
    const silent = await node({ silent: true });
    expect(await lookup(await client([silent], 50))).toEqual({ found: [], peers: 0, answered: 0 });
  });

  it('ignores malformed, unsolicited, and mismatched packets', async () => {
    const stranger = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => stranger.bind(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => stranger.close(() => resolve())));
    const reply = (query: Record<string, any>, r: unknown) => encode({ t: query['t'], y: 'r', r });
    const id = idAt(3, 1);

    const noisy = await node({
      id,
      respond: (query) => [
        Buffer.alloc(0),
        Buffer.from('not bencode'),
        Buffer.from('l'.repeat(9000)), // deeply nested
        encode(['a', 'list']),
        encode({ y: 'q', t: 'xx', q: 'ping', a: { id } }), // a query to us
        encode({ t: Buffer.from([0, 0, 0]), y: 'r', r: { id } }), // unknown transaction
        reply(query, { id, values: [compactPeers([PEER_A])] }),
        reply(query, { id, values: [compactPeers([PEER_B])] }), // a second answer is unsolicited
      ],
    });
    const badNodes = await node({ respond: (q) => [reply(q, { id: idAt(4, 1), nodes: Buffer.alloc(27) })] });
    const badId = await node({ respond: (q) => [reply(q, { id: Buffer.alloc(3), values: [compactPeers([PEER_B])] })] });
    const refuses = await node({ respond: (q) => [encode({ t: q['t'], y: 'e', e: [201, 'no'] })] });

    const { found } = await lookup(await client([noisy, badNodes, badId, refuses]));
    expect(found).toEqual([PEER_A]);
  });

  it('only accepts an answer from the node it asked', async () => {
    const imposter = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => imposter.bind(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => imposter.close(() => resolve())));
    const target = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => target.bind(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));
    // The imposter knows the transaction id but answers from another port.
    target.on('message', (packet, from) => {
      const t = packet.subarray(packet.indexOf('1:t2:') + 5).subarray(0, 2);
      imposter.send(encode({ t, y: 'r', r: { id: idAt(1, 1), values: [compactPeers([PEER_A])] } }), from.port, from.address);
    });
    const { found, answered } = await lookup(await client([target.address()], 100));
    expect({ found, answered }).toEqual({ found: [], answered: 0 });
  });

  it('stops after a limited number of queries and peers when nodes keep inventing more', async () => {
    let n = 0;
    const endless: MockDhtNode = await node({
      respond: (query) => {
        n += 1;
        // Ever closer ids, all pointing at loopback ports; each with 100 new peers.
        const fakes = Array.from({ length: 8 }, (_, i) => ({ id: idAt(Math.min(19, 1 + (n >> 4)), i), port: 1024 + ((n * 8 + i) % 60000) }));
        const values = Array.from({ length: 150 }, (_, i) => compactPeers([{ ip: `198.51.${n % 256}.${i}`, port: 1000 + n }]));
        return [encode({ t: query['t'], y: 'r', r: { id: idAt(1, 1), nodes: compactNodes([...fakes, endless]), values } })];
      },
    });
    const { peers, answered } = await lookup(await client([endless], 10));
    expect(peers).toBeLessThanOrEqual(MAX_LOOKUP_PEERS);
    expect(answered).toBeLessThanOrEqual(MAX_LOOKUP_QUERIES);
  });

  it('close() ends a lookup in progress', async () => {
    const silent = await node({ silent: true });
    const dht = await client([silent], 60_000);
    const pending = lookup(dht);
    setTimeout(() => void dht.close(), 30);
    await expect(pending).resolves.toMatchObject({ answered: 0 });
  });
});

describe('DhtPeerFinder', () => {
  it('looks again while more peers are wanted, and stops cleanly', async () => {
    const only = await node({ values: [compactPeers([PEER_A])] });
    let wanted = true;
    const batches: PeerAddress[][] = [];
    const finder = new DhtPeerFinder(INFO_HASH, {
      bootstrap: [`127.0.0.1:${only.port}`],
      queryTimeoutMs: 100,
      minGapMs: 20,
      intervalMs: 40,
      onPeers: (peers) => batches.push(peers),
      wantMorePeers: () => wanted,
    });
    finder.start();
    await waitFor(() => batches.length >= 3);
    wanted = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const count = batches.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(batches.length).toBe(count);
    await finder.stop();
  });

  it('warns when no node answers, and can be stopped at once', async () => {
    const silent = await node({ silent: true });
    const logs: string[] = [];
    const options = {
      bootstrap: [`127.0.0.1:${silent.port}`],
      queryTimeoutMs: 30,
      onPeers: () => undefined,
      wantMorePeers: () => true,
      log: (m: string) => logs.push(m),
    };
    const finder = new DhtPeerFinder(INFO_HASH, options);
    finder.start();
    await waitFor(() => logs.length > 0);
    expect(logs[0]).toMatch(/no DHT node answered/);
    await finder.stop();

    const hurried = new DhtPeerFinder(INFO_HASH, options);
    hurried.start();
    await hurried.stop();
    expect(logs).toHaveLength(1);
  });
});

describe('one DHT node for several torrents', () => {
  const OTHER_HASH = Buffer.alloc(20, 0x55);

  it("starts each torrent's lookup from the nodes earlier lookups found, and announces each torrent to its own nodes", async () => {
    const holder = await node({ id: idAt(8, 1), values: [compactPeers([PEER_A])] });
    const bootstrap = await startMockDhtNode({ id: idAt(0, 4), nodes: [holder] });
    const dht = await client([bootstrap]);
    await lookup(dht);
    await bootstrap.close(); // the routers are gone: the next torrent must find its way without them

    const found: PeerAddress[] = [];
    await dht.lookup(OTHER_HASH, (peers) => found.push(...peers));
    expect(found).toEqual([PEER_A]);
    expect(String(received(holder, 'get_peers').at(-1).info_hash)).toBe(String(OTHER_HASH));

    expect(await dht.announce(INFO_HASH, 7000)).toBe(1);
    expect(await dht.announce(OTHER_HASH, 7000)).toBe(1);
    expect(received(holder, 'announce_peer').map((a) => Buffer.from(a.info_hash).toString('hex'))).toEqual([
      INFO_HASH.toString('hex'),
      OTHER_HASH.toString('hex'),
    ]);
  });

  it('keeps its sockets while torrents stop, and a stopped torrent no longer hears of peers', async () => {
    const only = await node({ values: [compactPeers([PEER_A])] });
    const shared = new DhtNode({ bootstrap: [`127.0.0.1:${only.port}`], queryTimeoutMs: 100 });
    cleanups.push(() => shared.close());
    const finder = (infoHash: Buffer, batches: PeerAddress[][]) =>
      new DhtPeerFinder(infoHash, { node: shared, minGapMs: 20, intervalMs: 40, onPeers: (peers) => batches.push(peers), wantMorePeers: () => true });
    const first: PeerAddress[][] = [];
    const second: PeerAddress[][] = [];
    const a = finder(INFO_HASH, first);
    const b = finder(OTHER_HASH, second);
    a.start();
    b.start();
    await waitFor(() => first.length > 0 && second.length > 0);
    const clients = await shared.clients();

    await a.stop();
    const heard = first.length;
    const before = second.length;
    await waitFor(() => second.length >= before + 2);
    expect(first).toHaveLength(heard);
    expect(await shared.clients()).toBe(clients); // the same sockets throughout
    await b.stop();
  });
});

/** Queries of one kind that a node received. */
const received = (target: MockDhtNode, method: string) => target.queries.filter((q) => String(q['q']) === method).map((q) => q['a']);

describe('announcing', () => {
  it('announces to the closest nodes with the token each gave, and to no others', async () => {
    const reply = (query: Record<string, any>, r: object) => [encode({ t: query['t'], y: 'r', r })];
    const tokenNode = (id: Buffer, token?: string) => node({ id, respond: (q) => reply(q, { id, ...(token && { token }) }) });
    const near = await Promise.all(Array.from({ length: 8 }, (_, i) => tokenNode(idAt(4, i + 1), `token-${i}`)));
    const far = await tokenNode(idAt(1, 1), 'far');
    const bootstrap = await node({ id: idAt(0, 4), nodes: [...near, far] });
    const dht = await client([bootstrap]);
    expect(await dht.announce(INFO_HASH, 7000)).toBe(0); // no tokens yet

    await lookup(dht);
    expect(await dht.announce(INFO_HASH, 7000)).toBe(8);
    near.forEach((n, i) => {
      const [args, ...more] = received(n, 'announce_peer');
      expect(args).toMatchObject({ info_hash: INFO_HASH, port: 7000, implied_port: 0 });
      expect(String(args.token)).toBe(`token-${i}`);
      expect(more).toEqual([]);
    });
    expect(received(far, 'announce_peer')).toEqual([]);
    expect(near[0]?.queries.at(-1)?.['ro']).toBe(1);
  });

  it('announces once the port may be told, and again when that is due', async () => {
    const only = await node();
    const logs: string[] = [];
    let port: number | undefined;
    const finder = new DhtPeerFinder(INFO_HASH, {
      bootstrap: [`127.0.0.1:${only.port}`],
      queryTimeoutMs: 100,
      minGapMs: 20,
      intervalMs: 20,
      announceIntervalMs: 60,
      onPeers: () => undefined,
      wantMorePeers: () => false,
      announcePort: () => port,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => finder.stop());
    finder.start();
    await waitFor(() => logs.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received(only, 'announce_peer')).toEqual([]);

    port = 7001;
    finder.announceNow();
    await waitFor(() => received(only, 'announce_peer').length >= 2);
    expect(received(only, 'announce_peer')[0]).toMatchObject({ port: 7001 });
    expect(logs).toContain('Announced port 7001 to 1 DHT node');
  });
});

const hasIPv6 = Object.values(os.networkInterfaces()).some((list) => list?.some(({ address }) => address === '::1'));

(hasIPv6 ? describe : describe.skip)('the IPv6 DHT', () => {
  const PEER_6 = { ip: '2001:db8::1', port: 6881 };
  const compact6 = Buffer.concat([Buffer.from('20010db8000000000000000000000001', 'hex'), Buffer.from([0x1a, 0xe1])]);

  it('walks to the closest IPv6 node, and announces there', async () => {
    const closest = await node({ ipv6: true, id: idAt(8, 1), values: [compact6] });
    const bootstrap = await node({ ipv6: true, id: idAt(0, 4), nodes: [closest] });
    const dht = await DhtClient.open({ bootstrap: [`[0:0::1]:${bootstrap.port}`, '127.0.0.1:1'], queryTimeoutMs: 200 }, 6);
    cleanups.push(() => dht.close());

    expect((await lookup(dht)).found).toEqual([PEER_6]);
    expect(String(received(closest, 'get_peers')[0].want)).toBe('n6');
    expect(await dht.announce(INFO_HASH, 7000)).toBe(2);
    expect(received(closest, 'announce_peer')[0]).toMatchObject({ port: 7000 });
  });

  it('is searched along with the IPv4 one, and each peer is passed on once', async () => {
    const v4 = await node({ values: [compactPeers([PEER_A]), compact6] });
    const v6 = await node({ ipv6: true, values: [compact6] });
    const found: PeerAddress[] = [];
    const logs: string[] = [];
    const finder = new DhtPeerFinder(INFO_HASH, {
      bootstrap: [`127.0.0.1:${v4.port}`, `[::1]:${v6.port}`],
      queryTimeoutMs: 200,
      onPeers: (peers) => found.push(...peers),
      wantMorePeers: () => true,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => finder.stop());
    finder.start();
    await waitFor(() => logs.length > 0);
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining([PEER_A, PEER_6]));
    expect(logs[0]).toMatch(/^DHT lookup found 2 peers/);
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
