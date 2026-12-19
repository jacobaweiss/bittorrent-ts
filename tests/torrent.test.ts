import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { encode, rawDictValue } from '../src/bencode';
import { computeInfoHash, parseTorrent, parseTorrentFile } from '../src/torrent';

function makeValidTorrentDict(overrides: {
  root?: Record<string, unknown>;
  info?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const hash1 = Buffer.from('00112233445566778899aabbccddeeff00112233', 'hex');
  const hash2 = Buffer.from('fffe003a658099112233445566778899aabbccdd', 'hex');

  const info: Record<string, unknown> = {
    length: 700000,
    name: 'ubuntu-mini.iso',
    'piece length': 524288,
    pieces: Buffer.concat([hash1, hash2]),
    ...overrides.info,
  };

  return {
    announce: 'http://tracker.example.com:6969/announce',
    info,
    ...overrides.root,
  };
}

describe('torrent metadata parser', () => {
  describe('parseTorrent', () => {
    it('marks private torrents (BEP 27)', () => {
      const parse = (info: Record<string, unknown>) => parseTorrent(encode(makeValidTorrentDict({ info })));
      expect(parse({ private: 1 }).isPrivate).toBe(true);
      expect(parse({ private: 0 }).isPrivate).toBeUndefined();
      expect(parse({}).isPrivate).toBeUndefined();
    });

    it('parses a valid single-file torrent buffer with multiple pieces and non-UTF-8 hashes', () => {
      const hash1 = Buffer.from('00112233445566778899aabbccddeeff00112233', 'hex');
      const hash2 = Buffer.from('fffe003a658099112233445566778899aabbccdd', 'hex');
      const torrentDict = makeValidTorrentDict();
      const rawTorrent = encode(torrentDict);

      const expectedInfoHash = crypto
        .createHash('sha1')
        .update(encode(torrentDict['info']))
        .digest();

      const parsed = parseTorrent(rawTorrent);

      expect(parsed.announce).toBe('http://tracker.example.com:6969/announce');
      expect(parsed.announceList).toBeUndefined();
      expect(parsed.name).toBe('ubuntu-mini.iso');
      expect(parsed.length).toBe(700000);
      expect(parsed.pieceLength).toBe(524288);
      expect(parsed.pieceHashes).toHaveLength(2);
      expect(parsed.pieceHashes[0]?.equals(hash1)).toBe(true);
      expect(parsed.pieceHashes[1]?.equals(hash2)).toBe(true);
      expect(parsed.infoHash.equals(expectedInfoHash)).toBe(true);
      expect(parsed.infoHash).toHaveLength(20);
      expect(parsed.infoHashHex).toBe(expectedInfoHash.toString('hex'));
      expect(parsed.infoHashHex).toHaveLength(40);
    });

    it('parses optional announce-list tiers when present', () => {
      const torrentDict = makeValidTorrentDict({
        root: {
          'announce-list': [
            ['http://tracker1.example.com/announce'],
            [
              'https://tracker2.example.com/announce',
              'udp://tracker3.example.com:6969/announce',
            ],
          ],
        },
      });

      const parsed = parseTorrent(encode(torrentDict));

      expect(parsed.announceList).toEqual([
        ['http://tracker1.example.com/announce'],
        [
          'https://tracker2.example.com/announce',
          'udp://tracker3.example.com:6969/announce',
        ],
      ]);
    });

    describe('multi-file torrents', () => {
      const multi = (info: Record<string, unknown> = {}) =>
        encode({
          announce: 'http://tracker.example.com/announce',
          info: {
            name: 'multi-file-folder',
            'piece length': 256,
            pieces: Buffer.alloc(40, 0xab), // 2 pieces for 300 bytes
            files: [
              { length: 100, path: ['a.txt'] },
              { length: 0, path: ['empty'] },
              { length: 200, path: ['sub', 'b.txt'] },
            ],
            ...info,
          },
        });

      it('parses files with running offsets and a total length', () => {
        const parsed = parseTorrent(multi());
        expect(parsed.isMultiFile).toBe(true);
        expect(parsed.name).toBe('multi-file-folder');
        expect(parsed.length).toBe(300);
        expect(parsed.files).toEqual([
          { path: ['a.txt'], length: 100, offset: 0, padding: false },
          { path: ['empty'], length: 0, offset: 100, padding: false },
          { path: ['sub', 'b.txt'], length: 200, offset: 100, padding: false },
        ]);
      });

      it('gives single-file torrents a one-entry file list', () => {
        const parsed = parseTorrent(encode(makeValidTorrentDict()));
        expect(parsed.isMultiFile).toBe(false);
        expect(parsed.files).toEqual([{ path: ['ubuntu-mini.iso'], length: 700000, offset: 0, padding: false }]);
      });

      it('prefers path.utf-8 and name.utf-8, and marks BEP 47 padding files', () => {
        const parsed = parseTorrent(
          multi({
            'name.utf-8': 'dossier-é',
            pieces: Buffer.alloc(20, 0xab),
            files: [
              { length: 10, path: ['raw'], 'path.utf-8': ['café.txt'] },
              { length: 6, path: ['.pad', '6'], attr: 'p' },
            ],
          }),
        );
        expect(parsed.name).toBe('dossier-é');
        expect(parsed.files.map((f) => [f.path, f.padding])).toEqual([
          [['café.txt'], false],
          [['.pad', '6'], true],
        ]);
      });

      it.each<[string, Record<string, unknown>, RegExp]>([
        ['both length and files', { length: 300 }, /both "length" and "files"/],
        ['an empty file list', { files: [] }, /info\.files.*must not be empty/],
        ['a negative file length', { files: [{ length: -1, path: ['a'] }] }, /files\[0\]\.length/],
        ['a missing path', { files: [{ length: 300 }] }, /files\[0\]\.path/],
        ['an empty path', { files: [{ length: 300, path: [] }] }, /files\[0\]\.path/],
        ['an empty path component', { files: [{ length: 300, path: ['a', ''] }] }, /files\[0\]\.path/],
        ['only empty files', { files: [{ length: 0, path: ['a'] }] }, /total length must be positive/],
        ['too few piece hashes', { pieces: Buffer.alloc(20) }, /has 1 hashes.*needs 2/],
        ['too many piece hashes', { pieces: Buffer.alloc(60) }, /has 3 hashes.*needs 2/],
        ['a v2 torrent', { 'meta version': 2 }, /v2 and hybrid torrents are not supported/],
        ['a v2 file tree', { 'file tree': {} }, /v2 and hybrid torrents are not supported/],
      ])('rejects %s', (_label, info, error) => {
        expect(() => parseTorrent(multi(info))).toThrow(error);
      });
    });

    it('rejects a single-file torrent whose piece count does not match its length', () => {
      const raw = encode(makeValidTorrentDict({ info: { length: 2_000_000 } }));
      expect(() => parseTorrent(raw)).toThrow(/needs 4/);
    });

    it('rejects invalid pieces length (not divisible by 20 or empty)', () => {
      const notMultiple = encode(
        makeValidTorrentDict({
          info: { pieces: Buffer.alloc(21, 0x11) },
        }),
      );
      expect(() => parseTorrent(notMultiple)).toThrow(/info\.pieces/);

      const emptyPieces = encode(
        makeValidTorrentDict({
          info: { pieces: Buffer.alloc(0) },
        }),
      );
      expect(() => parseTorrent(emptyPieces)).toThrow(/info\.pieces/);

      const wrongTypePieces = encode(
        makeValidTorrentDict({
          info: { pieces: 12345 },
        }),
      );
      expect(() => parseTorrent(wrongTypePieces)).toThrow(/info\.pieces/);
    });

    it('accepts a torrent without announce, and reads its DHT nodes', () => {
      const trackerless = makeValidTorrentDict({
        root: { nodes: [['router.example.com', 6881], ['2001:db8::1', 1], ['no port'], 'junk', [5, 5]] },
      });
      delete trackerless['announce'];
      const parsed = parseTorrent(encode(trackerless));
      expect(parsed.announce).toBeUndefined();
      expect(parsed.nodes).toEqual(['router.example.com:6881', '[2001:db8::1]:1']);
      expect(parseTorrent(encode(makeValidTorrentDict({ root: { nodes: 'junk' } }))).nodes).toBeUndefined();
    });

    it('rejects missing required top-level and info fields', () => {
      const noInfo = makeValidTorrentDict();
      delete noInfo['info'];
      expect(() => parseTorrent(encode(noInfo))).toThrow(/info/);

      const requiredInfoFields = [
        'name',
        'piece length',
        'length',
        'pieces',
      ] as const;

      for (const field of requiredInfoFields) {
        const dict = makeValidTorrentDict();
        const info = dict['info'] as Record<string, unknown>;
        delete info[field];
        expect(() => parseTorrent(encode(dict))).toThrow(field);
      }
    });

    it('rejects invalid announce URLs and non-positive or non-integer sizes', () => {
      const badUrl = encode(
        makeValidTorrentDict({
          root: { announce: 'not-a-valid-url' },
        }),
      );
      expect(() => parseTorrent(badUrl)).toThrow(/announce/);

      const emptyName = encode(
        makeValidTorrentDict({
          info: { name: '' },
        }),
      );
      expect(() => parseTorrent(emptyName)).toThrow(/info\.name/);

      const zeroLength = encode(
        makeValidTorrentDict({
          info: { length: 0 },
        }),
      );
      expect(() => parseTorrent(zeroLength)).toThrow(/info\.length/);

      const negativePieceLength = encode(
        makeValidTorrentDict({
          info: { 'piece length': -16384 },
        }),
      );
      expect(() => parseTorrent(negativePieceLength)).toThrow(
        /info\.piece length/,
      );
    });

    it('rejects truncated or non-dictionary bencoded payloads', () => {
      expect(() => parseTorrent(Buffer.alloc(0))).toThrow();
      expect(() => parseTorrent(Buffer.from('d8:announce'))).toThrow();
      expect(() => parseTorrent(encode(['not', 'a', 'dict']))).toThrow(
        /dictionary/,
      );
    });
  });

  describe('parseTorrentFile', () => {
    it('reads and parses a .torrent file from disk', async () => {
      const tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'bittorrent-ts-test-'),
      );
      const torrentPath = path.join(tempDir, 'sample.torrent');

      try {
        const torrentDict = makeValidTorrentDict();
        await fs.writeFile(torrentPath, encode(torrentDict));

        const parsed = await parseTorrentFile(torrentPath);

        expect(parsed.name).toBe('ubuntu-mini.iso');
        expect(parsed.length).toBe(700000);
        expect(parsed.pieceLength).toBe(524288);
        expect(parsed.pieceHashes).toHaveLength(2);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('parses the real ubuntu-mini.torrent fixture file', async () => {
      const fixturePath = path.join(__dirname, 'fixtures', 'ubuntu-mini.torrent');
      const parsed = await parseTorrentFile(fixturePath);

      expect(parsed.announce).toBe('https://torrent.ubuntu.com/announce');
      expect(parsed.name).toBe('ubuntu-mini-iso-26.04-mini-iso-amd64.iso');
      expect(parsed.length).toBe(127991808);
      expect(parsed.pieceLength).toBe(262144);
      expect(parsed.pieceHashes).toHaveLength(
        Math.ceil(parsed.length / parsed.pieceLength),
      );
      expect(parsed.pieceHashes).toHaveLength(489);
      for (const hash of parsed.pieceHashes) {
        expect(hash).toHaveLength(20);
      }
      expect(parsed.infoHash).toHaveLength(20);
      expect(parsed.infoHashHex).toBe(
        'ca0c4719abb5bfbc360eaea5d66ff337a3761532',
      );
      expect(parsed.infoHashHex).toMatch(/^[0-9a-f]{40}$/);

      // Cross-check against hashing the raw `info` dictionary slice in the fixture
      const rawBytes = await fs.readFile(fixturePath);
      const infoMarker = rawBytes.indexOf(Buffer.from('4:info'));
      const rawInfoSlice = rawBytes.subarray(infoMarker + 6, rawBytes.length - 1);
      const rawInfoHash = crypto.createHash('sha1').update(rawInfoSlice).digest();
      expect(parsed.infoHash.equals(rawInfoHash)).toBe(true);
    });

    it('fails fast when the .torrent file does not exist', async () => {
      await expect(
        parseTorrentFile('/tmp/definitely-missing-file-12345.torrent'),
      ).rejects.toThrow();
    });
  });

  describe('computeInfoHash', () => {
    it('matches the known test vector with non-UTF-8 bytes in pieces regardless of key order', () => {
      const pieceHash = Buffer.from(
        'fffe003a658099112233445566778899aabbccdd',
        'hex',
      );

      // Intentionally unsorted object keys
      const info = {
        pieces: pieceHash,
        'piece length': 524288,
        name: 'test-distro.iso',
        length: 524288,
      };

      const expectedBencodedInfo = Buffer.concat([
        Buffer.from(
          'd6:lengthi524288e4:name15:test-distro.iso12:piece lengthi524288e6:pieces20:',
        ),
        pieceHash,
        Buffer.from('e'),
      ]);
      const expectedHash = crypto
        .createHash('sha1')
        .update(expectedBencodedInfo)
        .digest();

      const actualHash = computeInfoHash(encode(info));
      expect(actualHash).toHaveLength(20);
      expect(actualHash.equals(expectedHash)).toBe(true);
      expect(actualHash.toString('hex')).toMatch(/^[0-9a-f]{40}$/);
    });

    it.each([
      ['unsorted keys', Buffer.from('1:ai1e')],
      ['an integer above 2^53', Buffer.from('1:zi9007199254740993e')],
      ['a key that is not UTF-8', Buffer.concat([Buffer.from('1:'), Buffer.from([0xff]), Buffer.from('i1e')])],
      ['a __proto__ key', Buffer.from('9:__proto__d1:xi1ee')],
    ])('hashes the original bytes of an info dictionary with %s', (_name, extra) => {
      const info = Buffer.concat([
        Buffer.from('d6:lengthi5e4:name1:a12:piece lengthi5e6:pieces20:'),
        Buffer.alloc(20, 1),
        extra,
        Buffer.from('e'),
      ]);
      const file = Buffer.concat([
        Buffer.from('d8:announce15:http://tracker/4:info'),
        info,
        Buffer.from('7:comment2:hie'),
      ]);
      expect(rawDictValue(file, 'info')).toEqual(info);
      expect(parseTorrent(file).infoHash).toEqual(crypto.createHash('sha1').update(info).digest());
    });
  });
});
