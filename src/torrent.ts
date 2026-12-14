import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import {
  asBuffer,
  asDict,
  asList,
  asNumber,
  asString,
  BencodeDict,
  decode,
  encode,
} from './bencode';

/**
 * Parsed metadata for a single-file `.torrent` file.
 */
export interface TorrentMetadata {
  announce: string;
  announceList?: string[][];
  name: string;
  length: number;
  pieceLength: number;
  pieceHashes: Buffer[];
  infoHash: Buffer;
  infoHashHex: string;
}

export type TorrentFile = TorrentMetadata;

const PIECE_HASH_BYTE_LENGTH = 20;

function validateAnnounceUrl(announce: string): void {
  if (announce.trim() === '' || announce !== announce.trim()) {
    throw new Error(`Invalid "announce" URL: "${announce}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(announce);
  } catch {
    throw new Error(`Invalid "announce" URL: "${announce}"`);
  }
  if (!parsed.protocol || !parsed.host) {
    throw new Error(`Invalid "announce" URL: "${announce}"`);
  }
}

function readPositiveInteger(
  dict: BencodeDict,
  key: string,
  prefix = '',
): number {
  const label = prefix ? `${prefix}.${key}` : key;
  const raw = dict[key];
  if (raw === undefined) {
    throw new Error(`Missing required field "${label}"`);
  }
  const value = asNumber(raw, label);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid "${label}": must be a positive integer`);
  }
  return value;
}

function parseAnnounceList(raw: unknown): string[][] {
  const tiers = asList(raw, 'announce-list');
  return tiers.map((tier, tierIdx) => {
    const entries = asList(tier, `announce-list[${tierIdx}]`);
    return entries.map((entry, entryIdx) =>
      asString(entry, `announce-list[${tierIdx}][${entryIdx}]`),
    );
  });
}

function slicePieceHashes(pieces: Buffer): Buffer[] {
  if (pieces.length === 0 || pieces.length % PIECE_HASH_BYTE_LENGTH !== 0) {
    throw new Error(
      `Invalid "info.pieces": byte length must be a positive multiple of ${PIECE_HASH_BYTE_LENGTH}`,
    );
  }

  const pieceHashes: Buffer[] = [];
  for (let offset = 0; offset < pieces.length; offset += PIECE_HASH_BYTE_LENGTH) {
    pieceHashes.push(pieces.subarray(offset, offset + PIECE_HASH_BYTE_LENGTH));
  }
  return pieceHashes;
}

/**
 * Computes the 20-byte SHA-1 `info_hash` by re-encoding the `info` dictionary.
 * Assumes canonical Bencode (UTF-8 dictionary keys in lexicographical order);
 * non-canonical `.torrent` files with non-UTF-8 keys or unsorted `info` keys
 * would require hashing the raw `info` slice directly.
 */
export function computeInfoHash(info: BencodeDict): Buffer {
  const bencodedInfo = encode(info);
  return crypto.createHash('sha1').update(bencodedInfo).digest();
}

/**
 * Parses and validates a single-file `.torrent` Bencoded buffer.
 */
export function parseTorrent(buf: Buffer): TorrentMetadata {
  const root = asDict(decode(buf), 'torrent');

  if (root['announce'] === undefined) {
    throw new Error('Missing required field "announce"');
  }
  const announce = asString(root['announce'], 'announce');
  validateAnnounceUrl(announce);

  if (root['info'] === undefined) {
    throw new Error('Missing required field "info"');
  }
  const info = asDict(root['info'], 'info');

  if (Array.isArray(info['files'])) {
    throw new Error('Multi-file torrents are not yet supported');
  }

  if (info['name'] === undefined) {
    throw new Error('Missing required field "info.name"');
  }
  const name = asString(info['name'], 'info.name');
  if (name.length === 0) {
    throw new Error('Invalid "info.name": must not be empty');
  }

  const pieceLength = readPositiveInteger(info, 'piece length', 'info');
  const length = readPositiveInteger(info, 'length', 'info');

  if (info['pieces'] === undefined) {
    throw new Error('Missing required field "info.pieces"');
  }
  const pieces = asBuffer(info['pieces'], 'info.pieces');
  const pieceHashes = slicePieceHashes(pieces);

  const infoHash = computeInfoHash(info);
  const infoHashHex = infoHash.toString('hex');

  const metadata: TorrentMetadata = {
    announce,
    name,
    length,
    pieceLength,
    pieceHashes,
    infoHash,
    infoHashHex,
  };

  if (root['announce-list'] !== undefined) {
    metadata.announceList = parseAnnounceList(root['announce-list']);
  }

  return metadata;
}

/**
 * Reads a `.torrent` file from disk and parses its metadata.
 */
export async function parseTorrentFile(
  filePath: string,
): Promise<TorrentMetadata> {
  const buf = await fs.readFile(filePath);
  return parseTorrent(buf);
}
