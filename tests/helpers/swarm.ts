import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { encode, rawDictValue } from '../../src/bencode';
import { pieceCount } from '../../src/piece-queue';
import { parseTorrent } from '../../src/torrent';
import { PeerAddress } from '../../src/tracker';
import { TestTorrent } from './mock-peer';

export interface TorrentFixture {
  /** Bencoded `.torrent` file contents. */
  file: Buffer;
  /** The exact bytes of its info dictionary. */
  info: Buffer;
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
export function makeTorrentFile(
  payload: Buffer,
  pieceLength: number,
  announce: string,
  name: string,
  extraInfo: Record<string, unknown> = {},
): TorrentFixture {
  const info = { ...extraInfo, length: payload.length, name, 'piece length': pieceLength, pieces: pieceHashes(payload, pieceLength) };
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
    info: rawDictValue(file, 'info') as Buffer,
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
  /** The peers it answers with; may be changed. */
  peers: PeerAddress[];
  close(): Promise<void>;
}

/** What a scripted tracker does with one announce: a body to bencode, an HTTP status, or no answer. */
export type TrackerReply = Record<string, unknown> | { status: number } | 'hang';

export interface MockTrackerOptions {
  failureReason?: string;
  /** `interval` in the response, in seconds. Default 1800. */
  interval?: number;
  /** Overrides the default reply. `n` counts announces from 0. */
  respond?: (url: string, n: number) => TrackerReply | undefined;
}

/**
 * Starts an HTTP tracker on 127.0.0.1 answering every announce with `peers`
 * in compact form (read at request time, so the array can change), with
 * `failureReason` if given, or with whatever `respond` returns.
 */
export async function startMockTracker(
  peers: PeerAddress[],
  options: MockTrackerOptions = {},
): Promise<MockTracker> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const n = requests.length;
    requests.push(url);
    const reply: TrackerReply = options.respond?.(url, n) ??
      (options.failureReason
        ? { 'failure reason': options.failureReason }
        : { interval: options.interval ?? 1800, peers: compactPeers(peers) });
    if (reply === 'hang') {
      return; // never answer; closeAllConnections() ends it
    }
    if ('status' in reply && typeof reply.status === 'number' && Object.keys(reply).length === 1) {
      res.statusCode = reply.status;
      res.end();
      return;
    }
    res.end(encode(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    announceUrl: `http://127.0.0.1:${port}/announce`,
    requests,
    peers,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export { compactPeers };
