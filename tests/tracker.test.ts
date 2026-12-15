import {
  buildTrackerUrl,
  DEFAULT_PEER_ID_PREFIX,
  DEFAULT_PORT,
  generatePeerId,
  percentEncodeBuffer,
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
