import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { encode } from '../../src/bencode';
import { pieceCount } from '../../src/piece-queue';
import { parseTorrent } from '../../src/torrent';
import { PeerAddress } from '../../src/tracker';
import { TestTorrent } from './mock-peer';

export interface TorrentFixture {
  /** Bencoded `.torrent` file contents. */
  file: Buffer;
  /** The same torrent for mock peers, with its real info_hash. */
  torrent: TestTorrent;
}

function pieceHashes(payload: Buffer, pieceLength: number): Buffer {
  const hashes: Buffer[] = [];
  for (let i = 0; i < pieceCount(payload.length, pieceLength); i += 1) {
    const piece = payload.subarray(i * pieceLength, (i + 1) * pieceLength);
    hashes.push(crypto.createHash('sha1').update(piece).digest());
  }
  return Buffer.concat(hashes);
}

/** Bencodes a real single-file `.torrent` for `payload`, announcing to `announce`. */
export function makeTorrentFile(payload: Buffer, pieceLength: number, announce: string, name: string): TorrentFixture {
  const info = { length: payload.length, name, 'piece length': pieceLength, pieces: pieceHashes(payload, pieceLength) };
  return fixture(encode({ announce, info }), payload);
}

export interface MultiFileEntry {
  /** Path below the torrent's root directory, `/`-separated. */
  path: string;
  content: Buffer;
}

/**
 * Bencodes a real multi-file `.torrent` named `name` (the root directory).
 * Pieces are hashed over every file's content joined in order.
 */
export function makeMultiFileTorrent(
  files: MultiFileEntry[],
  pieceLength: number,
  announce: string,
  name: string,
): TorrentFixture & { payload: Buffer } {
  const payload = Buffer.concat(files.map((f) => f.content));
  const info = {
    files: files.map((f) => ({ length: f.content.length, path: f.path.split('/') })),
    name,
    'piece length': pieceLength,
    pieces: pieceHashes(payload, pieceLength),
  };
  return { ...fixture(encode({ announce, info }), payload), payload };
}

function fixture(file: Buffer, payload: Buffer): TorrentFixture {
  const meta = parseTorrent(file);
  return {
    file,
    torrent: {
      infoHash: meta.infoHash,
      length: meta.length,
      pieceLength: meta.pieceLength,
      pieceHashes: meta.pieceHashes,
      payload,
    },
  };
}

function compactPeers(peers: PeerAddress[]): Buffer {
  return Buffer.concat(
    peers.map(({ ip, port }) => {
      const buf = Buffer.alloc(6);
      ip.split('.').forEach((octet, i) => buf.writeUInt8(Number(octet), i));
      buf.writeUInt16BE(port, 4);
      return buf;
    }),
  );
}

export interface MockTracker {
  announceUrl: string;
  /** Raw request URLs (path + query) received. */
  requests: string[];
  close(): Promise<void>;
}

/**
 * Starts an HTTP tracker on 127.0.0.1 answering every announce with `peers`
 * in compact form, or with `failureReason` if given.
 */
export async function startMockTracker(
  peers: PeerAddress[],
  options: { failureReason?: string } = {},
): Promise<MockTracker> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const body = options.failureReason
      ? { 'failure reason': options.failureReason }
      : { interval: 1800, peers: compactPeers(peers) };
    res.end(encode(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    announceUrl: `http://127.0.0.1:${port}/announce`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
