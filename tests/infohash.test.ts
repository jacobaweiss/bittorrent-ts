import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as bencoder from '../src/bencode';

function computeInfoHash(torrentBuffer: Buffer): string {
  const metadata = bencoder.decode(torrentBuffer);
  const bencodedInfo = bencoder.encode(metadata.info);
  return crypto.createHash('sha1').update(bencodedInfo).digest('hex');
}

describe('Torrent info_hash computation', () => {
  it('computes the exact SHA-1 info_hash from a decoded torrent structure', () => {
    // 20-byte non-UTF8 SHA-1 piece hash (contains bytes that would corrupt if decoded as UTF-8)
    const pieceHash = Buffer.from(
      'fffe003a658099112233445566778899aabbccdd',
      'hex'
    );

    const torrentData = {
      announce: 'http://ubuntu.com',
      info: {
        length: 524288,
        name: 'test-distro.iso',
        'piece length': 524288,
        pieces: pieceHash,
      },
    };

    // Expected hash computed directly from the known bencoded `info` dictionary
    const expectedBencodedInfo = Buffer.concat([
      Buffer.from('d6:lengthi524288e4:name15:test-distro.iso12:piece lengthi524288e6:pieces20:'),
      pieceHash,
      Buffer.from('e'),
    ]);
    const expectedHash = crypto
      .createHash('sha1')
      .update(expectedBencodedInfo)
      .digest('hex');

    const rawTorrent = bencoder.encode(torrentData);
    const actualHash = computeInfoHash(rawTorrent);

    expect(actualHash).toBe(expectedHash);
    expect(actualHash).toHaveLength(40);
  });

  it('matches the known info_hash of a real .torrent file on disk', () => {
    const torrentPath = path.join(__dirname, 'fixtures', 'sample.torrent');

    // Skip gracefully if you haven't placed a real .torrent fixture yet
    if (!fs.existsSync(torrentPath)) {
      console.warn(`Skipping real file test: ${torrentPath} not found`);
      return;
    }

    const rawTorrent = fs.readFileSync(torrentPath);
    const metadata = bencoder.decode(rawTorrent);
    const actualHash = computeInfoHash(rawTorrent);

    // Replace with the known SHA-1 hash of your specific .torrent file
    const EXPECTED_TORRENT_HASH = 'your_40_char_hex_info_hash_here';

    expect(metadata.info).toBeDefined();
    expect(Buffer.isBuffer(metadata.info.pieces)).toBe(true);
    expect(metadata.info.pieces.length % 20).toBe(0);
    expect(actualHash).toBe(EXPECTED_TORRENT_HASH);
  });
});
