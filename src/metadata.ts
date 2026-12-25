import { DEFAULT_MAX_CONNECTIONS, formatMs, IncomingPeers, runPeerPool } from './downloader';
import {
  encodeExtendedHandshake,
  encodeMetadataReject,
  encodeMetadataRequest,
  EXTENDED_HANDSHAKE_ID,
  METADATA_PIECE_LENGTH,
  parseExtendedHandshake,
  parseMetadataMessage,
  UT_METADATA_ID,
} from './extension';
import { Log } from './log';
import { MessageId } from './message';
import { PeerConnection, SelfConnectionError } from './peer';
import { PeerOutcome, PeerPool } from './peer-pool';
import { DEFAULT_PIPELINE_DEPTH } from './peer-session';
import { computeInfoHash } from './torrent';
import { formatPeer, PeerAddress } from './tracker';
import { CLIENT_VERSION } from './version';
import { errorMessage, FailureError } from './errors';

/**
 * Fetches a torrent's `info` dictionary from its peers (BEP 9), for a magnet
 * link. Each peer is asked for all of it, so if the result doesn't match the
 * info hash we know who sent it. The first good copy wins.
 */

/** Largest info dictionary accepted: room for about 800,000 pieces. */
export const MAX_METADATA_BYTES = 16 * 1024 * 1024;
/** Peers asked at once. Each sends a full copy, so fewer than for a download. */
export const METADATA_CONNECTIONS = 10;
/** Requests in flight per peer. Clients reject a peer that asks for much at once. */
const METADATA_PIPELINE = 4;
export const DEFAULT_METADATA_REQUEST_TIMEOUT_MS = 15_000;

/** The peer's metadata doesn't match the info hash; it should not be asked again. */
export class CorruptMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptMetadataError';
  }
}

export interface FetchMetadataOptions {
  infoHash: Buffer;
  peerId: Buffer;
  pool: PeerPool;
  incoming?: IncomingPeers;
  signal?: AbortSignal;
  /** Fail after this long without receiving any metadata. */
  timeoutMs: number;
  /** Give up on a peer that sends nothing useful for this long. */
  requestTimeoutMs?: number;
  maxConnections?: number;
  onPeersLow?: () => void;
  log?: Log;
}

/** Resolves with the raw info dictionary, verified against the info hash. */
export async function fetchMetadata(options: FetchMetadataOptions): Promise<Buffer> {
  const { infoHash, pool, log } = options;
  const internal = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, internal.signal]) : internal.signal;
  let found: Buffer | undefined;
  let failure: Error | undefined;

  // Ends the pool run, for whatever reason.
  const listeners = new Set<() => void>();
  const run = {
    get isFinished(): boolean {
      return signal.aborted;
    },
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const onAbort = (): void => [...listeners].forEach((listener) => listener());
  signal.addEventListener('abort', onAbort, { once: true });

  const peerErrors: string[] = [];
  const fail = (reason: string): void => {
    const details = peerErrors.slice(-3).map((e) => `\n  ${e}`).join('');
    failure ??= new FailureError('nobody-found', `Could not get the torrent's metadata from any peer (${reason})${details}`);
    internal.abort();
  };
  const timer = setTimeout(() => fail(`none arrived for ${formatMs(options.timeoutMs)}`), options.timeoutMs);

  const worker = async (peer: PeerAddress, incoming?: PeerConnection): Promise<PeerOutcome> => {
    const label = incoming ? `${formatPeer(peer)} (incoming)` : formatPeer(peer);
    let conn = incoming;
    try {
      conn ??= await PeerConnection.connect({ host: peer.ip, port: peer.port, infoHash, peerId: options.peerId, signal });
      const metadata = await fetchFromPeer(conn, options, signal, () => timer.refresh());
      if (!computeInfoHash(metadata).equals(infoHash)) {
        throw new CorruptMetadataError('its metadata does not match the info hash');
      }
      found ??= metadata;
      internal.abort();
      return 'productive';
    } catch (err) {
      if (signal.aborted) {
        return 'failed'; // we hung up
      }
      const message = `${label}: ${errorMessage(err)}`;
      peerErrors.push(message);
      const corrupt = err instanceof CorruptMetadataError;
      log?.(`No metadata from ${message}`, corrupt ? 'warning' : 'peer-failure');
      return corrupt || err instanceof SelfConnectionError ? 'banned' : 'failed';
    } finally {
      await conn?.close();
    }
  };

  try {
    if (!signal.aborted) {
      await runPeerPool({
        pool,
        queue: run,
        limit: Math.min(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS, METADATA_CONNECTIONS),
        // Any number of peers can turn out to be useless, so always look for more.
        lowPeerThreshold: Infinity,
        connectedCount: () => 0,
        ...(options.onPeersLow !== undefined && { onPeersLow: options.onPeersLow }),
        onExhausted: () => fail('no peer is left to ask'),
        ...(options.incoming !== undefined && { incoming: options.incoming }),
        worker,
      });
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
  if (options.signal?.aborted) {
    throw new Error('Download aborted');
  }
  if (found) {
    return found;
  }
  throw failure ?? new Error('Metadata download ended early');
}

/** Downloads the whole info dictionary from one peer. The caller checks the hash. */
async function fetchFromPeer(
  conn: PeerConnection,
  options: FetchMetadataOptions,
  signal: AbortSignal,
  onProgress: () => void,
): Promise<Buffer> {
  if (!conn.supportsExtensions) {
    throw new Error('it does not support the extension protocol');
  }
  const listenPort = options.incoming?.publicPort;
  const send = (extendedId: number, payload: Buffer): void => {
    conn.sendExtended(extendedId, payload).catch(() => undefined); // a pending read reports it
  };
  send(
    EXTENDED_HANDSHAKE_ID,
    encodeExtendedHandshake({
      pex: false,
      metadata: true,
      version: CLIENT_VERSION,
      reqq: DEFAULT_PIPELINE_DEPTH,
      ...(listenPort !== undefined && { port: listenPort }),
    }),
  );

  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_METADATA_REQUEST_TIMEOUT_MS;
  let deadline = Date.now() + timeoutMs;
  /** Set once the peer's extended handshake has arrived. */
  let transfer: { id: number; size: number; pieces: Array<Buffer | undefined>; next: number; received: number } | undefined;

  const requestMore = (): void => {
    while (transfer && transfer.next < transfer.pieces.length && transfer.next - transfer.received < METADATA_PIPELINE) {
      send(transfer.id, encodeMetadataRequest(transfer.next));
      transfer.next += 1;
    }
  };

  for (;;) {
    signal.throwIfAborted();
    const message = await conn.readMessage(Math.max(1, deadline - Date.now()));
    if (Date.now() >= deadline) {
      throw new Error(`it sent no metadata for ${formatMs(timeoutMs)}`); // only other messages
    }
    if (message === null || message.id !== MessageId.Extended) {
      continue;
    }
    const body = message.payload.subarray(1);
    if (message.payload[0] === EXTENDED_HANDSHAKE_ID && !transfer) {
      const { extensions, metadataSize: size } = parseExtendedHandshake(body);
      const id = extensions.get('ut_metadata');
      if (id === undefined || size === undefined) {
        throw new Error('it has no metadata to offer');
      }
      if (size > MAX_METADATA_BYTES) {
        throw new Error(`its metadata is too large (${size} bytes)`);
      }
      transfer = { id, size, pieces: new Array(Math.ceil(size / METADATA_PIECE_LENGTH)).fill(undefined), next: 0, received: 0 };
    } else if (message.payload[0] === UT_METADATA_ID && transfer) {
      const { type, piece, data } = parseMetadataMessage(body);
      if (type === 'request') {
        send(transfer.id, encodeMetadataReject(piece)); // we have nothing to share
        continue;
      }
      if (type === 'reject') {
        throw new Error('it refused to send its metadata');
      }
      if (piece >= transfer.next || transfer.pieces[piece] !== undefined) {
        continue; // not something we're waiting for
      }
      const expected = Math.min(METADATA_PIECE_LENGTH, transfer.size - piece * METADATA_PIECE_LENGTH);
      if (data.length !== expected) {
        throw new Error(`it sent ${data.length} bytes for metadata piece ${piece}, expected ${expected}`);
      }
      transfer.pieces[piece] = data;
      transfer.received += 1;
      onProgress();
      if (transfer.received === transfer.pieces.length) {
        return Buffer.concat(transfer.pieces as Buffer[]);
      }
    } else {
      continue;
    }
    deadline = Date.now() + timeoutMs;
    requestMore();
  }
}
