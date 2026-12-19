import * as crypto from 'crypto';
import * as net from 'net';
import { AddressInfo } from 'net';
import { encode } from '../../src/bencode';
import { Bitfield } from '../../src/bitfield';
import { parseExtendedHandshake, parseMetadataMessage } from '../../src/extension';
import {
  formatExtended,
  formatHave,
  formatPiece,
  MessageFramer,
  MessageId,
  parseRequest,
  serializeMessage,
} from '../../src/message';
import { extensionReserved, HANDSHAKE_LENGTH, parseHandshake, serializeHandshake } from '../../src/peer';
import { pieceCount } from '../../src/piece-queue';

export interface TestTorrent {
  infoHash: Buffer;
  length: number;
  pieceLength: number;
  pieceHashes: Buffer[];
  payload: Buffer;
}

/** Builds an in-memory torrent over random bytes. */
export function makeTestTorrent(length: number, pieceLength: number): TestTorrent {
  const payload = crypto.randomBytes(length);
  const pieceHashes: Buffer[] = [];
  for (let i = 0; i < pieceCount(length, pieceLength); i += 1) {
    const piece = payload.subarray(i * pieceLength, Math.min(length, (i + 1) * pieceLength));
    pieceHashes.push(crypto.createHash('sha1').update(piece).digest());
  }
  return { infoHash: crypto.randomBytes(20), length, pieceLength, pieceHashes, payload };
}

export interface MockPeerOptions {
  /** Piece indices this peer has. Default: all. */
  pieces?: number[];
  /** Send a Bitfield right after the handshake. Default `true`. */
  sendBitfield?: boolean;
  /** Announce `pieces` via Have messages after this many ms (implies no Bitfield). */
  announceAfterMs?: number;
  /** Unchoke when the client says Interested. Default `true`. */
  unchoke?: boolean;
  /** Hold requests and answer them in batches every N ms (exposes pipelining depth). */
  batchMs?: number;
  /** Answer each request this many ms after it arrives (a high-latency link). */
  latencyMs?: number;
  /** Answer one request at a time, this many ms apart (a low-bandwidth link). */
  blockEveryMs?: number;
  /** Ignore every request (simulates a stalled peer). */
  stall?: boolean;
  /** After serving this many blocks, send Choke and drop queued requests. */
  chokeAfterBlocks?: number;
  /** After serving this many blocks, destroy the connection. */
  closeAfterBlocks?: number;
  /** Destroy the connection this many ms after the handshake. */
  closeAfterMs?: number;
  /** Flip a byte in every block served for these pieces. */
  corruptPieces?: number[];
  /** Ignore requests for these pieces only. */
  stallPieces?: number[];
  /** Stop answering for good after serving this many blocks, keeping the connection open. */
  stallAfterBlocks?: number;
  /** Unchoke again this many ms after `chokeAfterBlocks` took effect. */
  unchokeAfterMs?: number;
  /** Set the extension bit and send these `[extended id, payload]` messages after the client's extended handshake. */
  extended?: Array<[number, Buffer]>;
  /** Offer the raw info dictionary through `ut_metadata` (BEP 9). */
  metadata?: {
    info: Buffer;
    /** `metadata_size` to claim, if not the real one. */
    size?: number;
    /** Answer requests with a reject message, or not at all. */
    refuse?: 'reject' | 'ignore';
  };
  /** Raw bytes to send along with the Unchoke. */
  extraMessages?: Buffer[];
  /** Peer id to use. Default: random for each connection. */
  peerId?: Buffer;
  /** Address to listen on. Default `127.0.0.1`. */
  host?: string;
}

export interface MockPeerStats {
  connections: number;
  requests: number;
  blocksServed: number;
  /** Most requests seen outstanding (received but unanswered) at once. */
  maxOutstanding: number;
  /** Times the last outstanding request was answered, leaving the pipeline empty (`blockEveryMs` only). */
  drained: number;
  /** Ids of all messages received, in order. */
  messageIds: number[];
  keepAlives: number;
  /** `[index, begin, length]` of every Request and Cancel received. */
  requested: number[][];
  cancelled: number[][];
  /** Payloads of extended messages received, with their extended id as the first byte. */
  extended: Buffer[];
  /** Metadata pieces requested. */
  metadataRequests: number[];
  /** Reserved handshake bytes the client sent. */
  reserved?: Buffer;
}

/** The extended id mock peers want `ut_metadata` messages sent with. */
const MOCK_METADATA_ID = 7;

/** A seeding peer on 127.0.0.1 that serves blocks of a test torrent. */
export class MockPeer {
  readonly stats: MockPeerStats = {
    connections: 0,
    requests: 0,
    blocksServed: 0,
    maxOutstanding: 0,
    drained: 0,
    messageIds: [],
    keepAlives: 0,
    requested: [],
    cancelled: [],
    extended: [],
    metadataRequests: [],
  };
  private readonly sockets = new Set<net.Socket>();
  private readonly timers = new Set<NodeJS.Timeout>();

  private constructor(
    private readonly server: net.Server,
    readonly port: number,
    private readonly host: string,
  ) {}

  get address(): { ip: string; port: number } {
    return { ip: this.host, port: this.port };
  }

  static async start(torrent: TestTorrent, options: MockPeerOptions = {}): Promise<MockPeer> {
    const host = options.host ?? '127.0.0.1';
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, resolve);
    });
    const peer = new MockPeer(server, (server.address() as AddressInfo).port, host);
    server.on('connection', (socket) => peer.handle(socket, torrent, options));
    return peer;
  }

  /** Opens a connection to a client that is listening, then behaves as usual. Resolves when it closes. */
  dial(port: number, torrent: TestTorrent, options: MockPeerOptions = {}): Promise<void> {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    return new Promise((resolve) => {
      socket.on('close', () => resolve());
      this.handle(socket, torrent, options, true);
    });
  }

  async close(): Promise<void> {
    this.timers.forEach((t) => clearTimeout(t));
    this.sockets.forEach((s) => s.destroy());
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private handle(socket: net.Socket, torrent: TestTorrent, options: MockPeerOptions, dialled = false): void {
    this.stats.connections += 1;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);

    const numPieces = torrent.pieceHashes.length;
    const pieces = options.pieces ?? Array.from({ length: numPieces }, (_, i) => i);
    const corrupt = new Set(options.corruptPieces ?? []);
    const framer = new MessageFramer();
    let handshakeBuf = Buffer.alloc(0);
    let handshaken = false;
    let choked = true;
    let served = 0;
    let queued: Buffer[] = [];
    let outstanding = 0;
    const ownHandshake = serializeHandshake(
      torrent.infoHash,
      options.peerId ?? crypto.randomBytes(20),
      options.extended || options.metadata ? extensionReserved() : undefined,
    );

    const write = (buf: Buffer): void => {
      if (!socket.destroyed) socket.write(buf);
    };

    const serve = (request: Buffer): void => {
      if (socket.destroyed || choked) return;
      const { index, begin, length } = parseRequest({ id: MessageId.Request, payload: request });
      const offset = index * torrent.pieceLength + begin;
      const block = Buffer.from(torrent.payload.subarray(offset, offset + length));
      if (corrupt.has(index) && block.length > 0) {
        block[0] = (block[0] as number) ^ 0xff;
      }
      write(formatPiece(index, begin, block));
      served += 1;
      this.stats.blocksServed += 1;
      if (options.closeAfterBlocks !== undefined && served >= options.closeAfterBlocks) {
        socket.destroy();
      } else if (options.chokeAfterBlocks !== undefined && served === options.chokeAfterBlocks) {
        choked = true;
        queued = [];
        write(serializeMessage(MessageId.Choke));
        if (options.unchokeAfterMs !== undefined) {
          this.later(options.unchokeAfterMs, () => {
            choked = false;
            write(serializeMessage(MessageId.Unchoke));
          });
        }
      }
    };

    const flush = (): void => {
      const batch = queued;
      queued = [];
      batch.forEach(serve);
    };

    let clientMetadataId = 0;
    const onMetadataMessage = (extId: number, body: Buffer, metadata: NonNullable<MockPeerOptions['metadata']>): void => {
      const { info, size = info.length, refuse } = metadata;
      if (extId === 0) {
        clientMetadataId = parseExtendedHandshake(body).extensions.get('ut_metadata') ?? 0;
        write(formatExtended(0, encode({ m: { ut_metadata: MOCK_METADATA_ID }, metadata_size: size })));
      } else if (extId === MOCK_METADATA_ID && refuse !== 'ignore') {
        const { piece } = parseMetadataMessage(body);
        this.stats.metadataRequests.push(piece);
        const data = info.subarray(piece * 16384, (piece + 1) * 16384);
        const reply = refuse === 'reject' ? [encode({ msg_type: 2, piece })] : [encode({ msg_type: 1, piece, total_size: size }), data];
        write(formatExtended(clientMetadataId, Buffer.concat(reply)));
      }
    };

    const onMessage = (id: number, payload: Buffer): void => {
      this.stats.messageIds.push(id);
      if (id === MessageId.Extended) {
        this.stats.extended.push(Buffer.from(payload));
        options.extended?.forEach(([extId, body]) => write(formatExtended(extId, body)));
        if (options.metadata) onMetadataMessage(payload[0] as number, payload.subarray(1), options.metadata);
        return;
      }
      if (id === MessageId.Request || id === MessageId.Cancel) {
        const list = id === MessageId.Request ? this.stats.requested : this.stats.cancelled;
        list.push([payload.readUInt32BE(0), payload.readUInt32BE(4), payload.readUInt32BE(8)]);
      }
      if (id === MessageId.Interested && options.unchoke !== false && choked && served === 0) {
        choked = false;
        write(Buffer.concat([serializeMessage(MessageId.Unchoke), ...(options.extraMessages ?? [])]));
      } else if (id === MessageId.Request) {
        this.stats.requests += 1;
        if (options.stall || choked) return;
        if (options.stallPieces?.includes(payload.readUInt32BE(0))) return;
        if (options.stallAfterBlocks !== undefined && served >= options.stallAfterBlocks) return;
        if (options.blockEveryMs !== undefined) {
          const interval = options.blockEveryMs;
          const serveNext = (): void => {
            const next = queued.shift();
            if (!next) return;
            serve(next);
            if (queued.length === 0) this.stats.drained += 1;
            else this.later(interval, serveNext);
          };
          queued.push(payload);
          this.stats.maxOutstanding = Math.max(this.stats.maxOutstanding, queued.length);
          if (queued.length === 1) this.later(interval, serveNext);
          return;
        }
        if (options.latencyMs !== undefined) {
          outstanding += 1;
          this.stats.maxOutstanding = Math.max(this.stats.maxOutstanding, outstanding);
          this.later(options.latencyMs, () => {
            outstanding -= 1;
            serve(payload);
          });
          return;
        }
        if (options.batchMs === undefined) {
          serve(payload);
          return;
        }
        queued.push(payload);
        this.stats.maxOutstanding = Math.max(this.stats.maxOutstanding, queued.length);
        if (queued.length === 1) this.later(options.batchMs, flush);
      }
    };

    if (dialled) {
      write(ownHandshake);
    }
    socket.on('data', (chunk: Buffer) => {
      if (!handshaken) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        if (handshakeBuf.length < HANDSHAKE_LENGTH) return;
        const hs = parseHandshake(handshakeBuf.subarray(0, HANDSHAKE_LENGTH));
        if (!hs.infoHash.equals(torrent.infoHash)) {
          socket.destroy();
          return;
        }
        handshaken = true;
        this.stats.reserved = hs.reserved;
        const bitfield = Bitfield.createEmpty(numPieces);
        pieces.forEach((i) => bitfield.setPiece(i));
        const greeting = dialled ? [] : [ownHandshake];
        if (options.announceAfterMs !== undefined) {
          this.later(options.announceAfterMs, () => pieces.forEach((i) => write(formatHave(i))));
        } else if (options.sendBitfield !== false) {
          greeting.push(serializeMessage(MessageId.Bitfield, bitfield.buffer));
        }
        write(Buffer.concat(greeting));
        if (options.closeAfterMs !== undefined) {
          this.later(options.closeAfterMs, () => socket.destroy());
        }
        chunk = handshakeBuf.subarray(HANDSHAKE_LENGTH);
      }
      for (const msg of framer.push(chunk)) {
        if (msg) onMessage(msg.id, msg.payload);
        else this.stats.keepAlives += 1;
      }
    });
  }
}
