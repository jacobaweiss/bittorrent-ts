import * as http from 'http';
import { AddressInfo } from 'net';
import { encode } from '../src/bencode';
import {
  announce,
  announceToAll,
  buildTrackerUrl,
  formatPeer,
  isConnectablePeer,
  normalizePeerIp,
  parseCompactPeers6,
  DEFAULT_ANNOUNCE_INTERVAL,
  DEFAULT_PEER_ID_PREFIX,
  DEFAULT_PORT,
  DEFAULT_TRACKER_RETRY_DELAYS_MS,
  generatePeerId,
  MAX_TRACKER_RESPONSE_BYTES,
  parseCompactPeers,
  parseTrackerResponse,
  percentEncodeBuffer,
  requestPeers,
  selectTrackerUrls,
  TrackerTorrent,
} from '../src/tracker';
import { TorrentMetadata } from '../src/torrent';

function makeTorrentStub(
  overrides: Partial<Pick<TorrentMetadata, 'announce' | 'infoHash' | 'length'>> = {},
): Pick<TorrentMetadata, 'announce' | 'infoHash' | 'length'> {
  return {
    announce: 'http://tracker.example.com:6969/announce',
    infoHash: Buffer.from(
      '00112233445566778899aabbccddeeff0080feff',
      'hex',
    ),
    length: 700000,
    ...overrides,
  };
}

function decodeRawPercentEncoded(encoded: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    const ch = encoded[i];
    if (ch === '%') {
      const hex = encoded.slice(i + 1, i + 3);
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else if (ch !== undefined) {
      bytes.push(ch.charCodeAt(0));
    }
  }
  return Buffer.from(bytes);
}

describe('tracker URL & peer_id helpers', () => {
  describe('generatePeerId', () => {
    it('generates a 20-byte Buffer with the default client prefix', () => {
      const peerId = generatePeerId();

      expect(Buffer.isBuffer(peerId)).toBe(true);
      expect(peerId).toHaveLength(20);
      expect(peerId.subarray(0, DEFAULT_PEER_ID_PREFIX.length).toString('ascii')).toBe(
        DEFAULT_PEER_ID_PREFIX,
      );
    });

    it('generates distinct random suffixes across invocations', () => {
      const a = generatePeerId();
      const b = generatePeerId();

      expect(a.equals(b)).toBe(false);
    });

    it('supports a custom prefix up to 20 bytes and rejects longer prefixes', () => {
      const custom = generatePeerId('-TS0001-');
      expect(custom).toHaveLength(20);
      expect(custom.subarray(0, 8).toString('ascii')).toBe('-TS0001-');

      expect(() => generatePeerId('x'.repeat(21))).toThrow(/at most 20 bytes/);
    });
  });

  describe('percentEncodeBuffer', () => {
    it('leaves RFC 3986 unreserved ASCII bytes unencoded', () => {
      const unreserved = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~';
      expect(percentEncodeBuffer(Buffer.from(unreserved, 'ascii'))).toBe(
        unreserved,
      );
    });

    it('encodes arbitrary binary bytes accurately without UTF-8 corruption', () => {
      const raw = Buffer.from([0x00, 0x20, 0x25, 0x26, 0x3d, 0x80, 0xfe, 0xff]);
      expect(percentEncodeBuffer(raw)).toBe(
        '%00%20%25%26%3d%80%fe%ff',
      );
    });

    it('round-trips all 256 possible byte values accurately', () => {
      const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      const encoded = percentEncodeBuffer(allBytes);
      const decoded = decodeRawPercentEncoded(encoded);

      expect(decoded.equals(allBytes)).toBe(true);
      // Ensure no UTF-8 replacement character sequence (%ef%bf%bd) was introduced
      expect(encoded).not.toContain('%ef%bf%bd');
    });
  });

  describe('buildTrackerUrl', () => {
    it('constructs a valid announce URL with exact percent-encoded non-UTF-8 info_hash and peer_id', () => {
      const infoHash = Buffer.from([
        0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x00, 0x20,
        0x41, 0x5a, 0x61, 0x7a, 0x2d, 0x5f, 0x2e, 0x7e, 0x80, 0xff,
      ]);
      const peerId = Buffer.concat([
        Buffer.from('-BT0001-', 'ascii'),
        Buffer.from([
          0x00, 0x0a, 0x20, 0x2b, 0x3f, 0x7f, 0x80, 0x90, 0xa0, 0xb0, 0xfe, 0xff,
        ]),
      ]);
      const torrent = makeTorrentStub({
        announce: 'http://tracker.example.com:6969/announce',
        infoHash,
        length: 1048576,
      });

      const url = buildTrackerUrl(torrent, peerId);

      const expectedInfoHash =
        '%124Vx%9a%bc%de%f0%00%20AZaz-_.~%80%ff';
      const expectedPeerId =
        '-BT0001-%00%0a%20%2b%3f%7f%80%90%a0%b0%fe%ff';

      expect(url).toBe(
        `http://tracker.example.com:6969/announce` +
          `?info_hash=${expectedInfoHash}` +
          `&peer_id=${expectedPeerId}` +
          `&port=${DEFAULT_PORT}` +
          `&uploaded=0` +
          `&downloaded=0` +
          `&left=1048576` +
          `&compact=1`,
      );

      // Verify raw query parameter values decode back to the exact original 20-byte buffers
      const queryString = url.split('?')[1] ?? '';
      const rawParams = new Map(
        queryString.split('&').map((pair) => {
          const eq = pair.indexOf('=');
          return [pair.slice(0, eq), pair.slice(eq + 1)] as const;
        }),
      );

      expect(decodeRawPercentEncoded(rawParams.get('info_hash') ?? '').equals(infoHash)).toBe(true);
      expect(decodeRawPercentEncoded(rawParams.get('peer_id') ?? '').equals(peerId)).toBe(true);
    });

    it('preserves existing query parameters on the announce URL', () => {
      const infoHash = Buffer.alloc(20, 0xff);
      const peerId = Buffer.alloc(20, 0x80);
      const torrent = makeTorrentStub({
        announce: 'https://tracker.example.com/announce?passkey=abc123&auth=1',
        infoHash,
        length: 512,
      });

      const url = buildTrackerUrl(torrent, peerId, 6889);

      expect(url.startsWith('https://tracker.example.com/announce?passkey=abc123&auth=1&info_hash=')).toBe(
        true,
      );
      expect(url).toContain(`info_hash=${'%ff'.repeat(20)}`);
      expect(url).toContain(`peer_id=${'%80'.repeat(20)}`);
      expect(url).toContain('&port=6889&uploaded=0&downloaded=0&left=512&compact=1');
    });

    it('handles announce URLs ending with ? or & cleanly', () => {
      const torrentTrailingQ = makeTorrentStub({
        announce: 'http://tracker.example.com/announce?',
      });
      const torrentTrailingAmp = makeTorrentStub({
        announce: 'http://tracker.example.com/announce?foo=bar&',
      });
      const peerId = generatePeerId();

      const urlQ = buildTrackerUrl(torrentTrailingQ, peerId);
      const urlAmp = buildTrackerUrl(torrentTrailingAmp, peerId);

      expect(urlQ).toContain('/announce?info_hash=');
      expect(urlQ).not.toContain('??');
      expect(urlQ).not.toContain('?&');

      expect(urlAmp).toContain('/announce?foo=bar&info_hash=');
      expect(urlAmp).not.toContain('&&');
    });

    it('supports explicit option overrides', () => {
      const torrent = makeTorrentStub({ length: 1000 });
      const peerId = generatePeerId();

      const url = buildTrackerUrl(torrent, peerId, {
        port: 7000,
        uploaded: 100,
        downloaded: 250,
        left: 750,
        compact: 0,
        announceUrl: 'http://override.example.com/announce',
      });

      expect(url).toContain('http://override.example.com/announce?info_hash=');
      expect(url).toContain('&port=7000&uploaded=100&downloaded=250&left=750&compact=0');
    });

    it('rejects invalid infoHash, peerId, port, or announce URL', () => {
      const torrent = makeTorrentStub();
      const validPeerId = generatePeerId();

      expect(() =>
        buildTrackerUrl(
          makeTorrentStub({ infoHash: Buffer.alloc(19) }),
          validPeerId,
        ),
      ).toThrow(/infoHash/);

      expect(() =>
        buildTrackerUrl(torrent, Buffer.alloc(21)),
      ).toThrow(/peerId/);

      expect(() => buildTrackerUrl(torrent, validPeerId, 0)).toThrow(/port/);
      expect(() => buildTrackerUrl(torrent, validPeerId, 70000)).toThrow(/port/);
      expect(() =>
        buildTrackerUrl(
          makeTorrentStub({ announce: 'not-a-url' }),
          validPeerId,
        ),
      ).toThrow();
    });
  });
});

function compactPeers(...peers: Array<[string, number]>): Buffer {
  return Buffer.concat(
    peers.map(([ip, port]) => {
      const buf = Buffer.alloc(6);
      ip.split('.').forEach((octet, i) => buf.writeUInt8(Number(octet), i));
      buf.writeUInt16BE(port, 4);
      return buf;
    }),
  );
}

describe('tracker response parsing', () => {
  describe('parseCompactPeers', () => {
    it('decodes 6-byte IPv4 + big-endian port entries', () => {
      const buf = compactPeers(['192.168.1.10', 6881], ['10.0.0.255', 65535], ['1.2.3.4', 1]);
      expect(parseCompactPeers(buf)).toEqual([
        { ip: '192.168.1.10', port: 6881 },
        { ip: '10.0.0.255', port: 65535 },
        { ip: '1.2.3.4', port: 1 },
      ]);
    });

    it('returns an empty list for an empty buffer', () => {
      expect(parseCompactPeers(Buffer.alloc(0))).toEqual([]);
    });

    it('rejects lengths that are not a multiple of 6', () => {
      expect(() => parseCompactPeers(Buffer.alloc(7))).toThrow(/multiple of 6/);
    });
  });

  describe('IPv6 helpers', () => {
    it('formats peers for display and de-duplication', () => {
      expect(formatPeer({ ip: '1.2.3.4', port: 5 })).toBe('1.2.3.4:5');
      expect(formatPeer({ ip: '2001:db8::1', port: 5 })).toBe('[2001:db8::1]:5');
    });

    it('compresses only the longest run of zero groups', () => {
      expect(parseCompactPeers6(Buffer.concat([Buffer.alloc(16), Buffer.from([0, 1])]))[0]?.ip).toBe('::');
      const addr = Buffer.from('20010db8000000010000000000000001', 'hex');
      expect(parseCompactPeers6(Buffer.concat([addr, Buffer.from([0, 1])]))[0]?.ip).toBe('2001:db8:0:1::1');
      const noRun = Buffer.from('00010002000300040005000600070008', 'hex');
      expect(parseCompactPeers6(Buffer.concat([noRun, Buffer.from([0, 1])]))[0]?.ip).toBe('1:2:3:4:5:6:7:8');
    });

    it('normalizes IPv4-mapped and upper-case addresses', () => {
      expect(normalizePeerIp('::FFFF:192.168.1.1')).toBe('192.168.1.1');
      expect(normalizePeerIp('::ffff:c0a8:101')).toBe('192.168.1.1');
      expect(normalizePeerIp('2001:DB8::1')).toBe('2001:db8::1');
    });

    it.each<[string, number, boolean]>([
      ['8.8.8.8', 6881, true],
      ['8.8.8.8', 0, false],
      ['0.0.0.0', 6881, false],
      ['239.1.1.1', 6881, false],
      ['255.255.255.255', 6881, false],
      ['2001:db8::1', 6881, true],
      ['::', 6881, false],
      ['ff02::1', 6881, false],
      ['peer.example.com', 6881, true],
    ])('isConnectablePeer(%s:%i) is %s', (ip, port, expected) => {
      expect(isConnectablePeer({ ip, port })).toBe(expected);
    });
  });

  describe('parseTrackerResponse', () => {
    it('parses interval and compact peers', () => {
      const body = encode({ interval: 900, peers: compactPeers(['127.0.0.1', 6881]) });
      expect(parseTrackerResponse(body)).toEqual({
        interval: 900,
        peers: [{ ip: '127.0.0.1', port: 6881 }],
      });
    });

    it('parses the dictionary peer format', () => {
      const body = encode({
        interval: 60,
        peers: [
          { ip: '10.1.2.3', port: 51413, 'peer id': Buffer.alloc(20, 1) },
          { ip: 'peer.example.com', port: 6882 },
        ],
      });
      expect(parseTrackerResponse(body).peers).toEqual([
        { ip: '10.1.2.3', port: 51413 },
        { ip: 'peer.example.com', port: 6882 },
      ]);
    });

    it('defaults interval when omitted', () => {
      const body = encode({ peers: Buffer.alloc(0) });
      expect(parseTrackerResponse(body).interval).toBe(DEFAULT_ANNOUNCE_INTERVAL);
    });

    it('drops duplicate and port-0 peers', () => {
      const body = encode({
        peers: compactPeers(['1.1.1.1', 80], ['1.1.1.1', 80], ['2.2.2.2', 0]),
      });
      expect(parseTrackerResponse(body).peers).toEqual([{ ip: '1.1.1.1', port: 80 }]);
    });

    it('parses compact IPv6 peers from peers6, merged after IPv4 peers', () => {
      const peers6 = Buffer.concat([
        Buffer.from('20010db800000000000000000000000100c8', 'hex'), // 2001:db8::1 port 200
        Buffer.from('00000000000000000000ffff0a0000011a0b', 'hex'), // ::ffff:10.0.0.1 port 6667
        Buffer.from('fe800000000000000202b3fffe1e83291f90', 'hex'), // fe80::202:b3ff:fe1e:8329 port 8080
      ]);
      const body = encode({ peers: compactPeers(['1.1.1.1', 80]), peers6 });
      expect(parseTrackerResponse(body).peers).toEqual([
        { ip: '1.1.1.1', port: 80 },
        { ip: '2001:db8::1', port: 200 },
        { ip: '10.0.0.1', port: 6667 },
        { ip: 'fe80::202:b3ff:fe1e:8329', port: 8080 },
      ]);
    });

    it('accepts a response with only peers6, and rejects a bad peers6 length', () => {
      const one = Buffer.from('20010db800000000000000000000000100c8', 'hex');
      expect(parseTrackerResponse(encode({ peers6: one })).peers).toEqual([{ ip: '2001:db8::1', port: 200 }]);
      expect(() => parseTrackerResponse(encode({ peers6: Buffer.alloc(17) }))).toThrow(/multiple of 18/);
    });

    it('reads min interval, tracker id, and warning message', () => {
      const body = encode({
        interval: 1800,
        'min interval': 300,
        'tracker id': 'xyz',
        'warning message': 'slow down',
        peers: Buffer.alloc(0),
      });
      expect(parseTrackerResponse(body)).toEqual({
        interval: 1800,
        minInterval: 300,
        trackerId: 'xyz',
        warning: 'slow down',
        peers: [],
      });
    });

    it('reads how many seeders and leechers there are, ignoring nonsense', () => {
      expect(parseTrackerResponse(encode({ complete: 12, incomplete: 3, peers: Buffer.alloc(0) }))).toMatchObject({ seeders: 12, leechers: 3 });
      const odd = parseTrackerResponse(encode({ complete: 'lots', incomplete: -1, peers: Buffer.alloc(0) }));
      expect(odd.seeders).toBeUndefined();
      expect(odd.leechers).toBeUndefined();
    });

    it('drops unconnectable addresses', () => {
      const body = encode({
        peers: compactPeers(['0.0.0.0', 80], ['224.0.0.1', 80], ['255.255.255.255', 80], ['5.5.5.5', 80]),
        peers6: Buffer.concat([Buffer.alloc(16), Buffer.from([0, 80])]), // ::
      });
      expect(parseTrackerResponse(body).peers).toEqual([{ ip: '5.5.5.5', port: 80 }]);
    });

    it('throws with the tracker failure reason', () => {
      const body = encode({ 'failure reason': 'torrent not registered' });
      expect(() => parseTrackerResponse(body)).toThrow(/torrent not registered/);
    });

    it('throws on malformed bencode, missing peers, and bad interval', () => {
      expect(() => parseTrackerResponse(Buffer.from('d8:intervali'))).toThrow(/Malformed/);
      expect(() => parseTrackerResponse(encode({ interval: 10 }))).toThrow(/peers/);
      expect(() =>
        parseTrackerResponse(encode({ interval: 0, peers: Buffer.alloc(0) })),
      ).toThrow(/interval/);
      expect(() =>
        parseTrackerResponse(encode({ peers: [{ ip: '1.2.3.4' }] })),
      ).toThrow(/peers\[0\]/);
    });
  });

  describe('selectTrackerUrls', () => {
    it('returns announce, then the announce-list entries, de-duplicated, skipping unsupported ones', () => {
      expect(
        selectTrackerUrls({
          announce: 'http://a.example/announce',
          announceList: [
            ['udp://b.example:80/announce', 'http://a.example/announce'],
            ['https://c.example/announce', 'not a url', 'wss://d.example'],
          ],
        }),
      ).toEqual(['http://a.example/announce', 'udp://b.example:80/announce', 'https://c.example/announce']);
    });

    it('leaves out UDP trackers when UDP is off', () => {
      expect(
        selectTrackerUrls(
          {
            announce: 'udp://tracker.example:1337/announce',
            announceList: [['udp://x.example:1/a'], ['http://y.example/announce']],
          },
          { udp: false },
        ),
      ).toEqual(['http://y.example/announce']);
    });

    it('returns an empty list when there is no supported tracker', () => {
      expect(selectTrackerUrls({ announce: 'wss://tracker.example/announce' })).toEqual([]);
    });
  });
});

describe('requestPeers (HTTP tracker client)', () => {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

  const servers: http.Server[] = [];

  async function startTracker(handler: Handler): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/announce`;
  }

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  function torrentFor(announce: string, announceList?: string[][]): TrackerTorrent {
    const torrent: TrackerTorrent = {
      announce,
      infoHash: Buffer.from('00112233445566778899aabbccddeeff0080feff', 'hex'),
      length: 12345,
    };
    if (announceList) {
      torrent.announceList = announceList;
    }
    return torrent;
  }

  const peerId = Buffer.from('-BT0001-abcdefghijkl', 'ascii');
  const NO_RETRY = { retryDelaysMs: [] };
  const FAST_RETRY = { retryDelaysMs: [10, 10] };

  it('sends the announce query and returns interval + compact peers', async () => {
    let requestedUrl = '';
    const announce = await startTracker((req, res) => {
      requestedUrl = req.url ?? '';
      res.end(encode({ interval: 1200, peers: compactPeers(['127.0.0.1', 6881], ['8.8.4.4', 51413]) }));
    });

    const result = await requestPeers(torrentFor(announce), peerId, 6889);

    expect(result).toEqual({
      interval: 1200,
      peers: [
        { ip: '127.0.0.1', port: 6881 },
        { ip: '8.8.4.4', port: 51413 },
      ],
    });
    expect(requestedUrl).toBe(
      '/announce?info_hash=%00%11%223DUfw%88%99%aa%bb%cc%dd%ee%ff%00%80%fe%ff' +
        '&peer_id=-BT0001-abcdefghijkl&port=6889&uploaded=0&downloaded=0&left=12345&compact=1&numwant=50',
    );
  });

  it('throws on non-2xx HTTP responses', async () => {
    const announce = await startTracker((_req, res) => {
      res.statusCode = 404;
      res.end('not found');
    });
    await expect(requestPeers(torrentFor(announce), peerId)).rejects.toThrow(/HTTP 404/);
  });

  it('includes a Bencoded failure reason sent with a non-2xx status', async () => {
    const announce = await startTracker((_req, res) => {
      res.statusCode = 400;
      res.end(encode({ 'failure reason': 'unregistered torrent' }));
    });
    await expect(requestPeers(torrentFor(announce), peerId)).rejects.toThrow(
      /HTTP 400 Bad Request: unregistered torrent/,
    );
  });

  it('rejects oversized tracker responses', async () => {
    const announce = await startTracker((_req, res) => {
      res.end(Buffer.alloc(MAX_TRACKER_RESPONSE_BYTES + 1));
    });
    await expect(requestPeers(torrentFor(announce), peerId)).rejects.toThrow(/exceeds/);
  });

  it('reports unreachable trackers', async () => {
    const announce = await startTracker(() => undefined);
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await expect(requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, NO_RETRY)).rejects.toThrow(
      /All trackers failed[\s\S]*fetch failed/,
    );
  });

  it('throws with the tracker failure reason', async () => {
    const announce = await startTracker((_req, res) => {
      res.end(encode({ 'failure reason': 'invalid info_hash' }));
    });
    await expect(requestPeers(torrentFor(announce), peerId)).rejects.toThrow(/invalid info_hash/);
  });

  it('throws on malformed bencode and invalid compact peer lengths', async () => {
    const malformed = await startTracker((_req, res) => res.end('this is not bencode'));
    await expect(requestPeers(torrentFor(malformed), peerId)).rejects.toThrow(/Malformed/);

    const badPeers = await startTracker((_req, res) => res.end(encode({ peers: Buffer.alloc(10) })));
    await expect(requestPeers(torrentFor(badPeers), peerId)).rejects.toThrow(/multiple of 6/);
  });

  it('times out a tracker that never responds', async () => {
    const announce = await startTracker(() => {
      /* never respond */
    });
    await expect(
      requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, { timeoutMs: 100, ...NO_RETRY }),
    ).rejects.toThrow(/timed out/);
  });

  it('uses a tracker from announce-list when announce is not supported', async () => {
    const announce = await startTracker((_req, res) => {
      res.end(encode({ interval: 30, peers: compactPeers(['5.6.7.8', 9000]) }));
    });
    const result = await requestPeers(
      torrentFor('wss://tracker.example/announce', [['wss://other.example'], [announce]]),
      peerId,
    );
    expect(result.peers).toEqual([{ ip: '5.6.7.8', port: 9000 }]);
  });

  it('fails clearly when no supported tracker exists', async () => {
    await expect(
      requestPeers(torrentFor('wss://tracker.example/announce'), peerId),
    ).rejects.toThrow(/No HTTP\(S\) or UDP tracker found/);
  });

  it('falls back to the next HTTP tracker when one fails', async () => {
    const broken = await startTracker((_req, res) => {
      res.statusCode = 500;
      res.end();
    });
    const working = await startTracker((_req, res) => {
      res.end(encode({ peers: compactPeers(['9.9.9.9', 1234]) }));
    });

    const result = await requestPeers(torrentFor(broken, [[broken], [working]]), peerId, DEFAULT_PORT, NO_RETRY);
    expect(result.peers).toEqual([{ ip: '9.9.9.9', port: 1234 }]);
  });

  it('reports every tracker failure when all fail', async () => {
    const a = await startTracker((_req, res) => {
      res.statusCode = 500;
      res.end();
    });
    const b = await startTracker((_req, res) => res.end(encode({ 'failure reason': 'nope' })));

    await expect(requestPeers(torrentFor(a, [[b]]), peerId, DEFAULT_PORT, NO_RETRY)).rejects.toThrow(
      /All trackers failed[\s\S]*HTTP 500[\s\S]*nope/,
    );
  });

  it('retries a tracker that answers 503, as torrent.ubuntu.com intermittently does', async () => {
    let calls = 0;
    const announce = await startTracker((_req, res) => {
      calls += 1;
      if (calls < 3) {
        res.statusCode = 503;
        res.end('<html>Service Unavailable</html>');
        return;
      }
      res.end(encode({ peers: compactPeers(['7.7.7.7', 7777]) }));
    });

    const result = await requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, FAST_RETRY);

    expect(result.peers).toEqual([{ ip: '7.7.7.7', port: 7777 }]);
    expect(calls).toBe(3);
  });

  it('retries 429 responses, timeouts, and connection failures', async () => {
    let calls = 0;
    const rateLimited = await startTracker((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.statusCode = 429;
        res.end();
        return;
      }
      res.end(encode({ peers: Buffer.alloc(0) }));
    });
    await expect(requestPeers(torrentFor(rateLimited), peerId, DEFAULT_PORT, FAST_RETRY)).resolves.toBeDefined();
    expect(calls).toBe(2);

    let slowCalls = 0;
    const slowOnce = await startTracker((_req, res) => {
      slowCalls += 1;
      if (slowCalls > 1) res.end(encode({ peers: Buffer.alloc(0) }));
    });
    await expect(
      requestPeers(torrentFor(slowOnce), peerId, DEFAULT_PORT, { timeoutMs: 100, ...FAST_RETRY }),
    ).resolves.toBeDefined();
    expect(slowCalls).toBe(2);
  });

  it('gives up after the last retry and reports the number of attempts', async () => {
    let calls = 0;
    const announce = await startTracker((_req, res) => {
      calls += 1;
      res.statusCode = 503;
      res.end();
    });

    await expect(requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, FAST_RETRY)).rejects.toThrow(
      /HTTP 503 Service Unavailable \(after 3 attempts\)/,
    );
    expect(calls).toBe(3);
  });

  it.each([
    ['a 404', (res: http.ServerResponse) => ((res.statusCode = 404), res.end())],
    ['a failure reason', (res: http.ServerResponse) => res.end(encode({ 'failure reason': 'nope' }))],
    ['malformed bencode', (res: http.ServerResponse) => res.end('garbage')],
  ])('does not retry %s', async (_name, respond) => {
    let calls = 0;
    const announce = await startTracker((_req, res) => {
      calls += 1;
      respond(res);
    });
    await expect(requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, FAST_RETRY)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('stops promptly when aborted while waiting to retry', async () => {
    const announce = await startTracker((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    const controller = new AbortController();
    const pending = requestPeers(torrentFor(announce), peerId, DEFAULT_PORT, {
      signal: controller.signal,
      retryDelaysMs: [60_000],
    });
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('uses 2 s and 5 s retry delays by default', () => {
    expect(DEFAULT_TRACKER_RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
  });

  it('stops immediately when the caller aborts, even if another tracker answered', async () => {
    const announce = await startTracker(() => {
      /* never respond */
    });
    const second = await startTracker((_req, res) => res.end(encode({ peers: Buffer.alloc(0) })));
    const controller = new AbortController();
    const started = Date.now();
    const pending = requestPeers(torrentFor(announce, [[second]]), peerId, DEFAULT_PORT, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('announces to every tracker at once and merges their peers', async () => {
    const urls: string[] = [];
    const a = await startTracker((req, res) => {
      urls.push(req.url ?? '');
      res.end(encode({ interval: 900, peers: compactPeers(['1.1.1.1', 1000], ['2.2.2.2', 2000]) }));
    });
    const b = await startTracker((req, res) => {
      urls.push(req.url ?? '');
      res.end(encode({ interval: 600, peers: compactPeers(['2.2.2.2', 2000], ['3.3.3.3', 3000]) }));
    });

    const result = await requestPeers(torrentFor(a, [[a], [b]]), peerId, DEFAULT_PORT, NO_RETRY);

    expect(result).toEqual({
      interval: 600,
      peers: [
        { ip: '1.1.1.1', port: 1000 },
        { ip: '2.2.2.2', port: 2000 },
        { ip: '3.3.3.3', port: 3000 },
      ],
    });
    expect(urls).toHaveLength(2);
  });

  it('sends event, numwant, and trackerid when asked', async () => {
    let url = '';
    const tracker = await startTracker((req, res) => {
      url = req.url ?? '';
      res.end(encode({ peers: Buffer.alloc(0) }));
    });
    await announce(torrentFor(tracker), peerId, tracker, 7000, {
      event: 'started',
      numwant: 80,
      trackerId: 'abc 1',
      downloaded: 5,
      left: 7,
    });
    expect(url).toContain('&port=7000&uploaded=0&downloaded=5&left=7&compact=1&numwant=80&event=started&trackerid=abc%201');
  });
});

describe('announceToAll', () => {
  it('reports each tracker outcome in announce-list order', async () => {
    const torrent: TrackerTorrent = {
      announce: 'http://127.0.0.1:1/announce', // nothing listens on port 1
      infoHash: Buffer.alloc(20),
      length: 1,
    };
    const results = await announceToAll(torrent, Buffer.alloc(20), DEFAULT_PORT, { retryDelaysMs: [] });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ url: 'http://127.0.0.1:1/announce', error: expect.any(String) });
  });
});
