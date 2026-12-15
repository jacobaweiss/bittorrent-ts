import * as crypto from 'crypto';
import { TorrentMetadata } from './torrent';

export const PEER_ID_LENGTH = 20;
export const INFO_HASH_LENGTH = 20;
export const DEFAULT_PEER_ID_PREFIX = '-BT0001-';
export const DEFAULT_PORT = 6881;

export interface BuildTrackerUrlOptions {
  port?: number;
  uploaded?: number;
  downloaded?: number;
  left?: number;
  compact?: boolean | 0 | 1;
  announceUrl?: string;
}

/**
 * Generates a 20-byte BitTorrent `peer_id` with an ASCII client prefix
 * followed by cryptographically random bytes.
 */
export function generatePeerId(prefix = DEFAULT_PEER_ID_PREFIX): Buffer {
  const prefixBuf = Buffer.from(prefix, 'utf8');
  if (prefixBuf.length > PEER_ID_LENGTH) {
    throw new Error(
      `Peer ID prefix must be at most ${PEER_ID_LENGTH} bytes, got ${prefixBuf.length}`,
    );
  }
  const randomLength = PEER_ID_LENGTH - prefixBuf.length;
  const randomBytes = crypto.randomBytes(randomLength);
  return Buffer.concat([prefixBuf, randomBytes]);
}

function isUnreservedByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

/**
 * Percent-encodes raw bytes per RFC 3986 / BitTorrent tracker requirements.
 * Unreserved ASCII bytes (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`) remain literal;
 * all other bytes are encoded as `%xx` lowercase hex without UTF-8 conversion.
 */
export function percentEncodeBuffer(buf: Buffer): string {
  let encoded = '';
  for (const byte of buf) {
    if (isUnreservedByte(byte)) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `%${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return encoded;
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid "${name}": must be a non-negative integer`);
  }
}

/**
 * Builds an HTTP(S) tracker announce URL with properly percent-encoded binary
 * `info_hash` and `peer_id` parameters, preserving any existing query parameters.
 */
export function buildTrackerUrl(
  torrent: Pick<TorrentMetadata, 'announce' | 'infoHash' | 'length'>,
  peerId: Buffer,
  portOrOptions: number | BuildTrackerUrlOptions = DEFAULT_PORT,
): string {
  const options: BuildTrackerUrlOptions =
    typeof portOrOptions === 'number' ? { port: portOrOptions } : portOrOptions;

  const baseUrl = options.announceUrl ?? torrent.announce;
  if (baseUrl.trim() === '' || baseUrl !== baseUrl.trim()) {
    throw new Error(`Invalid tracker announce URL: "${baseUrl}"`);
  }
  // Validate structural URL syntax without altering query encoding via URLSearchParams.
  new URL(baseUrl);

  if (torrent.infoHash.length !== INFO_HASH_LENGTH) {
    throw new Error(
      `Invalid "infoHash": expected ${INFO_HASH_LENGTH} bytes, got ${torrent.infoHash.length}`,
    );
  }
  if (peerId.length !== PEER_ID_LENGTH) {
    throw new Error(
      `Invalid "peerId": expected ${PEER_ID_LENGTH} bytes, got ${peerId.length}`,
    );
  }

  const port = options.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid "port": must be an integer between 1 and 65535`);
  }

  const uploaded = options.uploaded ?? 0;
  const downloaded = options.downloaded ?? 0;
  const left = options.left ?? torrent.length;
  assertNonNegativeInteger(uploaded, 'uploaded');
  assertNonNegativeInteger(downloaded, 'downloaded');
  assertNonNegativeInteger(left, 'left');

  const compactValue =
    options.compact === undefined
      ? 1
      : typeof options.compact === 'boolean'
        ? options.compact
          ? 1
          : 0
        : options.compact;

  const queryParams = [
    `info_hash=${percentEncodeBuffer(torrent.infoHash)}`,
    `peer_id=${percentEncodeBuffer(peerId)}`,
    `port=${port}`,
    `uploaded=${uploaded}`,
    `downloaded=${downloaded}`,
    `left=${left}`,
    `compact=${compactValue}`,
  ].join('&');

  const hashIndex = baseUrl.indexOf('#');
  const urlWithoutFragment =
    hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : baseUrl.slice(hashIndex);

  let separator: string;
  if (!urlWithoutFragment.includes('?')) {
    separator = '?';
  } else if (
    urlWithoutFragment.endsWith('?') ||
    urlWithoutFragment.endsWith('&')
  ) {
    separator = '';
  } else {
    separator = '&';
  }

  return `${urlWithoutFragment}${separator}${queryParams}${fragment}`;
}
