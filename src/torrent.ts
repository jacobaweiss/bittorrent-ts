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
  rawDictValue,
} from './bencode';

/**
 * One file in a torrent. Pieces are hashed over every file joined end to end
 * in list order; `offset` is where this file starts in that joined stream.
 */
export interface TorrentFileEntry {
  /** Path components below the torrent's root directory (`[name]` for a single-file torrent). */
  path: string[];
  length: number;
  offset: number;
  /** A BEP 47 padding file (`attr` contains `p`): its bytes are zeros and it is never written to disk. */
  padding: boolean;
}

/**
 * Parsed metadata for a single-file or multi-file `.torrent` file.
 */
export interface TorrentMetadata {
  /** Missing from a trackerless torrent, which needs the DHT. */
  announce?: string;
  announceList?: string[][];
  /** The file name (single-file) or the root directory name (multi-file). */
  name: string;
  /** Total size in bytes: the sum of every file's length. */
  length: number;
  /** Every file in order. A single-file torrent has one entry, `{ path: [name], offset: 0 }`. */
  files: TorrentFileEntry[];
  isMultiFile: boolean;
  pieceLength: number;
  pieceHashes: Buffer[];
  infoHash: Buffer;
  infoHashHex: string;
  /** `info.private` is 1 (BEP 27): peers may come only from the torrent's trackers. */
  isPrivate?: true;
  /** `host:port` of DHT nodes listed in the torrent, usually a trackerless one (BEP 5). */
  nodes?: string[];
  /** From the `.torrent`, outside the info dictionary: anyone may have changed them. */
  comment?: string;
  createdBy?: string;
}

export type TorrentFile = TorrentMetadata;

const PIECE_HASH_BYTE_LENGTH = 20;
/** Most `nodes` entries used. */
const MAX_NODES = 20;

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

function readNonNegativeInteger(raw: unknown, label: string): number {
  if (raw === undefined) {
    throw new Error(`Missing required field "${label}"`);
  }
  const value = asNumber(raw, label);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid "${label}": must be a non-negative integer`);
  }
  return value;
}

/** Reads `key`, preferring the `<key>.utf-8` variant some clients add. */
function preferUtf8(dict: BencodeDict, key: string): { raw: unknown; label: string } {
  const utf8Key = `${key}.utf-8`;
  if (dict[utf8Key] !== undefined) {
    return { raw: dict[utf8Key], label: utf8Key };
  }
  return { raw: dict[key], label: key };
}

function parseFileList(raw: unknown): TorrentFileEntry[] {
  const list = asList(raw, 'info.files');
  if (list.length === 0) {
    throw new Error('Invalid "info.files": must not be empty');
  }
  let offset = 0;
  return list.map((item, i) => {
    const prefix = `info.files[${i}]`;
    const entry = asDict(item, prefix);
    const length = readNonNegativeInteger(entry['length'], `${prefix}.length`);
    const { raw: rawPath, label } = preferUtf8(entry, 'path');
    if (rawPath === undefined) {
      throw new Error(`Missing required field "${prefix}.path"`);
    }
    const components = asList(rawPath, `${prefix}.${label}`).map((c, j) =>
      asString(c, `${prefix}.${label}[${j}]`),
    );
    if (components.length === 0 || components.some((c) => c.length === 0)) {
      throw new Error(`Invalid "${prefix}.${label}": must be a non-empty list of non-empty names`);
    }
    const attr = entry['attr'] === undefined ? '' : asString(entry['attr'], `${prefix}.attr`);
    const file: TorrentFileEntry = { path: components, length, offset, padding: attr.includes('p') };
    offset += length;
    if (!Number.isSafeInteger(offset)) {
      throw new Error('Invalid "info.files": total length is too large');
    }
    return file;
  });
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

/** Reads `nodes`: a list of `[host, port]`. They're only hints, so bad ones are skipped. */
function parseNodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.slice(0, MAX_NODES).flatMap((entry: unknown) => {
    const [host, port] = Array.isArray(entry) ? (entry as unknown[]) : [];
    if (!Buffer.isBuffer(host) || typeof port !== 'number') {
      return [];
    }
    const name = host.toString('utf8');
    return [name.includes(':') ? `[${name}]:${port}` : `${name}:${port}`];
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
 * Computes the 20-byte SHA-1 `info_hash` from the bytes of the `info`
 * dictionary exactly as they appear in the `.torrent` file.
 */
export function computeInfoHash(rawInfo: Buffer): Buffer {
  return crypto.createHash('sha1').update(rawInfo).digest();
}

/**
 * Parses and validates a single-file or multi-file (v1) `.torrent` buffer.
 * File paths are checked for structure only; see `validateFilePaths` in
 * `client.ts` for the safety checks done before writing to disk.
 */
export function parseTorrent(buf: Buffer): TorrentMetadata {
  const root = asDict(decode(buf), 'torrent');
  const trackers: Partial<TorrentMetadata> = {};

  if (root['announce'] !== undefined) {
    trackers.announce = asString(root['announce'], 'announce');
    validateAnnounceUrl(trackers.announce);
  }
  if (root['info'] === undefined) {
    throw new Error('Missing required field "info"');
  }
  const metadata = parseInfo(rawDictValue(buf, 'info') as Buffer);
  if (root['announce-list'] !== undefined) {
    trackers.announceList = parseAnnounceList(root['announce-list']);
  }
  const nodes = parseNodes(root['nodes']);
  if (nodes.length > 0) {
    trackers.nodes = nodes;
  }
  // Only informational: a malformed one is left out rather than rejected.
  const comment = root['comment'];
  const createdBy = root['created by'];
  return {
    ...metadata,
    ...trackers,
    ...(Buffer.isBuffer(comment) && comment.length > 0 && { comment: comment.toString('utf8') }),
    ...(Buffer.isBuffer(createdBy) && createdBy.length > 0 && { createdBy: createdBy.toString('utf8') }),
  };
}

/**
 * Parses and validates the `info` dictionary on its own, from its exact bytes:
 * the part of a `.torrent` that peers can send for a magnet link.
 */
export function parseInfo(rawInfo: Buffer): TorrentMetadata {
  const info = asDict(decode(rawInfo), 'info');

  // BitTorrent v2 and hybrid torrents hash files differently (`file tree`, SHA-256).
  if (info['meta version'] !== undefined || info['file tree'] !== undefined) {
    throw new Error('BitTorrent v2 and hybrid torrents are not supported');
  }

  const { raw: rawName, label: nameLabel } = preferUtf8(info, 'name');
  if (rawName === undefined) {
    throw new Error('Missing required field "info.name"');
  }
  const name = asString(rawName, `info.${nameLabel}`);
  if (name.length === 0) {
    throw new Error(`Invalid "info.${nameLabel}": must not be empty`);
  }

  const pieceLength = readPositiveInteger(info, 'piece length', 'info');

  const isMultiFile = info['files'] !== undefined;
  let files: TorrentFileEntry[];
  let length: number;
  if (isMultiFile) {
    if (info['length'] !== undefined) {
      throw new Error('Invalid "info": must not have both "length" and "files"');
    }
    files = parseFileList(info['files']);
    length = files.reduce((sum, f) => sum + f.length, 0);
    if (length === 0) {
      throw new Error('Invalid "info.files": total length must be positive');
    }
  } else {
    length = readPositiveInteger(info, 'length', 'info');
    files = [{ path: [name], length, offset: 0, padding: false }];
  }

  if (info['pieces'] === undefined) {
    throw new Error('Missing required field "info.pieces"');
  }
  const pieces = asBuffer(info['pieces'], 'info.pieces');
  const pieceHashes = slicePieceHashes(pieces);
  const expectedPieces = Math.ceil(length / pieceLength);
  if (pieceHashes.length !== expectedPieces) {
    throw new Error(
      `Invalid "info.pieces": has ${pieceHashes.length} hashes, but ${length} bytes in ` +
        `${pieceLength}-byte pieces needs ${expectedPieces}`,
    );
  }

  const infoHash = computeInfoHash(rawInfo);
  const infoHashHex = infoHash.toString('hex');

  const metadata: TorrentMetadata = {
    name,
    length,
    files,
    isMultiFile,
    pieceLength,
    pieceHashes,
    infoHash,
    infoHashHex,
  };

  if (info['private'] === 1) {
    metadata.isPrivate = true;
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
