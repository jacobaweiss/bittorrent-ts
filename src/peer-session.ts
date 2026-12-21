import {
  encodeExtendedHandshake,
  EXTENDED_HANDSHAKE_ID,
  MIN_PEX_INTERVAL_MS,
  parseExtendedHandshake,
  parsePex,
  UT_PEX_ID,
} from './extension';
import { Log } from './log';
import { FramedMessage, Message, MessageId, parseHave, parsePiece } from './message';
import { PeerConnection } from './peer';
import {
  BLOCK_SIZE,
  blockCount,
  blockLengthAt,
  PieceAvailability,
  PieceTask,
  PieceWorkQueue,
  samePeer,
  verifyPiece,
} from './piece-queue';
import { formatPeer, isLoopbackIp, PeerAddress } from './tracker';
import { ADVERTISED_REQUESTS, Uploader, UploadPeer } from './uploader';
import { CLIENT_VERSION } from './version';
import { clientName, RateMeter } from './peer-detail';
import type { PeerDetail } from './summary';
import { errorMessage, toError } from './errors';

/** Most `Request` messages in flight per peer (1 MiB of blocks). */
export const DEFAULT_PIPELINE_DEPTH = 64;
/** Requests kept in flight before a peer has shown how fast it is. */
export const MIN_PIPELINE_DEPTH = 8;
/** Keep about this much of a peer's recent throughput in flight. */
const PIPELINE_WINDOW_MS = 3_000;
/** Give up on a peer if its oldest outstanding request goes unanswered for this long. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Give up on a peer that keeps us choked for this long. */
export const DEFAULT_UNCHOKE_TIMEOUT_MS = 60_000;
/** Disconnect a peer that has had nothing we need for this long. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/** Disconnect and ban a peer after it corrupted this many pieces. */
export const MAX_HASH_FAILURES_PER_PEER = 3;
/** A peer is shown as snubbing us when a request has gone unanswered this long (well before the request timeout). */
export const SNUBBED_AFTER_MS = 15_000;

/** The peer sent too many corrupt pieces; it should not be retried. */
export class CorruptPeerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptPeerError';
  }
}

/** The peer had nothing we need for the idle timeout. */
export class IdlePeerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdlePeerError';
  }
}

/** Says when a session should end: usually the piece queue itself. */
export type SessionLifetime = Pick<PieceWorkQueue, 'isFinished' | 'onChange'>;

export interface PeerSessionContext {
  queue: PieceWorkQueue;
  /** Outlasts `queue` when we go on seeding. Default `queue`. */
  lifetime?: SessionLifetime;
  /** Shares our pieces with the peer. Without it, nothing is uploaded. */
  uploader?: Uploader;
  /** The torrent's piece length, used to bound how many pieces one peer holds. */
  pieceLength: number;
  /** Most requests in flight. Default 64; the peer's `reqq` lowers it. */
  pipelineDepth?: number;
  requestTimeoutMs?: number;
  unchokeTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Hands off a verified piece; resolves once it is safely stored. */
  onPiece: (task: PieceTask, data: Buffer) => Promise<void>;
  /**
   * `source` sent bad data in a piece. Returns how many times it has now done
   * so. If that reaches `MAX_HASH_FAILURES_PER_PEER`, the callee bans it.
   */
  onCorrupt: (source: PeerAddress) => number;
  /** Receives addresses from peer exchange. Without it, PEX is not offered. */
  onPexPeers?: (peers: PeerAddress[]) => void;
  /** Port we accept connections on, told to peers that support extensions. */
  listenPort?: number;
  /** Counts what was downloaded for nothing, shared by every peer of a torrent. */
  waste?: WasteCounter;
  log?: Log;
}

export interface WasteCounter {
  /** Bytes of corrupt pieces, of duplicate copies, and of blocks that came after their piece was done. */
  bytes: number;
  /** Pieces that failed their hash check. */
  corruptPieces: number;
}

/** What the peer list shows about a connected peer, except where we heard of it. */
export type PeerSessionSnapshot = Omit<PeerDetail, 'source'>;

const enum BlockState {
  Missing = 0,
  Requested = 1,
  Received = 2,
}

/** A piece this peer is downloading. */
interface HeldPiece {
  task: PieceTask;
  data: Buffer;
  blocks: Uint8Array;
  /** Which peer sent each received block; other peers' blocks were there when we took the piece. */
  sources: Array<PeerAddress | undefined>;
  /** First block not requested or received yet. */
  nextBlock: number;
  receivedCount: number;
  /** Taken in end-game while another worker also holds it. */
  duplicate: boolean;
}

/**
 * Downloads from one connected peer (and uploads to it, with an `uploader`):
 * `run()` goes on until the queue or `lifetime` finishes, then closes the
 * connection and returns. It rejects if the peer fails (connection error,
 * timeout, too many corrupt pieces) or has nothing we need; every piece it was
 * still downloading goes back to the queue first, with the blocks received.
 * `snapshot()` describes the peer for the peer list.
 *
 * One loop drives everything: each turn drops pieces finished elsewhere,
 * updates our interest, tops up the request pipeline, and then waits for a
 * message, a queue change, or a timeout.
 *
 * Requests run on across piece boundaries, so the pipeline never drains while
 * the peer still has something for us. The pipeline grows with the peer's
 * measured speed (`MIN_PIPELINE_DEPTH` plus the blocks received in the last
 * `PIPELINE_WINDOW_MS`), so a slow peer doesn't hoard pieces.
 */
export class PeerSession {
  readonly connectedAt = Date.now();
  private readonly queue: PieceWorkQueue;
  private readonly lifetime: SessionLifetime;
  private upload: UploadPeer | undefined;
  private readonly availability: PieceAvailability;
  private readonly maxDepth: number;
  private readonly blocksPerPiece: number;
  private readonly held = new Map<number, HeldPiece>();
  /** Unanswered requests, oldest first, keyed by `blockKey()`. */
  private readonly outstanding = new Map<number, { piece: HeldPiece; block: number }>();
  /** When the current oldest outstanding request became the oldest. */
  private oldestSince = 0;
  /** Verified pieces being stored. They count towards the memory bound. */
  private readonly writes = new Set<Promise<void>>();
  /** Arrival times of the latest blocks (at most `maxDepth`), for the pipeline depth. */
  private readonly arrivals: number[] = [];
  private peerReqq = Infinity;
  /** Follows messages in the order we handle them; `conn.choked` is ahead when messages are queued. */
  private choked = true;
  private chokedSince = Date.now();
  private notInterestedSince = Date.now();
  /** Something changed that could give this peer work (or take it away). */
  private workChanged = true;
  /** The pieces we have told the queue this peer has. */
  private readonly counted: Uint8Array;
  private countedTotal = 0;
  private lastPexAt = -Infinity;
  private warnedMalformed = false;
  /** What it sent us that we asked for. */
  private readonly received = new RateMeter();
  /** `v` from its extension handshake. Untrusted. */
  private clientVersion: string | undefined;

  private reading = false;
  private inbox: FramedMessage | undefined;
  private readError: Error | undefined;
  private signalled = false;
  private resolveWait: (() => void) | undefined;

  constructor(
    private readonly conn: PeerConnection,
    private readonly label: string,
    private readonly ctx: PeerSessionContext,
  ) {
    this.queue = ctx.queue;
    this.lifetime = ctx.lifetime ?? ctx.queue;
    this.maxDepth = ctx.pipelineDepth ?? DEFAULT_PIPELINE_DEPTH;
    if (!Number.isInteger(this.maxDepth) || this.maxDepth < 1) {
      throw new RangeError(`Invalid pipelineDepth: ${this.maxDepth}`);
    }
    this.blocksPerPiece = blockCount(ctx.pieceLength);
    this.counted = new Uint8Array(this.queue.total);
    this.availability = { hasPiece: (i) => conn.bitfield.hasPiece(i) };
  }

  async run(): Promise<void> {
    const unsubscribe = this.lifetime.onChange(() => {
      this.workChanged = true;
      this.wake();
    });
    try {
      this.upload = this.ctx.uploader?.add(this.conn); // sends our Bitfield, which must come first
      this.sendExtendedHandshake();
      while (!this.lifetime.isFinished) {
        if (this.queue.isComplete && this.countedTotal === this.queue.total) {
          throw new IdlePeerError(`Peer ${this.label} has every piece too`);
        }
        this.dropFinishedPieces();
        this.updateInterest();
        this.fillPipeline();
        await this.waitForEvent();
        if (this.lifetime.isFinished) {
          break;
        }
        if (this.inbox !== undefined) {
          const msg = this.inbox;
          this.inbox = undefined;
          if (msg !== null) {
            this.handleMessage(msg);
          }
        } else if (this.readError) {
          throw this.readError;
        }
      }
    } finally {
      unsubscribe();
      this.upload?.close();
      this.releaseAll();
      this.counted.forEach((has, index) => has && this.queue.countPeer(index, -1));
      await this.conn.close();
      await Promise.all(this.writes);
    }
  }

  /** For the peer list. Cheap: everything here is kept up to date as messages arrive. */
  snapshot(now = Date.now()): PeerSessionSnapshot {
    const { address, remotePeerId } = this.conn;
    const client = clientName(remotePeerId, this.clientVersion);
    return {
      ip: address.ip,
      port: address.port,
      ...(client !== undefined && { client }),
      connectedAt: new Date(this.connectedAt).toISOString(),
      progress: this.queue.total > 0 ? this.countedTotal / this.queue.total : 0,
      downloadSpeed: this.received.rate(now),
      uploadSpeed: this.upload?.uploaded.rate(now) ?? 0,
      downloadedBytes: this.received.total,
      uploadedBytes: this.upload?.uploaded.total ?? 0,
      amInterested: this.conn.interested,
      peerChoking: this.conn.choked,
      amChoking: this.upload?.choked ?? true,
      peerInterested: this.upload?.interested ?? false,
      optimistic: this.upload?.optimistic ?? false,
      snubbed: this.outstanding.size > 0 && now - this.oldestSince >= SNUBBED_AFTER_MS,
      requests: this.outstanding.size,
    };
  }

  // --- Waiting ---------------------------------------------------------------

  private wake(): void {
    this.signalled = true;
    this.resolveWait?.();
  }

  /** Resolves on the next message, queue change, or finished write; throws on a timeout. */
  private async waitForEvent(): Promise<void> {
    if (!this.reading && this.inbox === undefined && !this.readError) {
      this.reading = true;
      this.conn.readMessage().then(
        (msg) => {
          this.reading = false;
          this.inbox = msg;
          this.wake();
        },
        (err: unknown) => {
          this.reading = false;
          this.readError = toError(err);
          this.wake();
        },
      );
    }
    const limit = this.nextTimeout();
    if (!this.signalled) {
      await new Promise<void>((resolve) => {
        const timer =
          limit === undefined ? undefined : setTimeout(() => this.resolveWait?.(), Math.max(0, limit.at - Date.now()));
        this.resolveWait = () => {
          clearTimeout(timer);
          this.resolveWait = undefined;
          resolve();
        };
      });
    }
    if (!this.signalled && limit !== undefined) {
      const now = this.nextTimeout(); // later by now, if we have been uploading
      if (now && now.at <= limit.at) {
        throw limit.error();
      }
    }
    this.signalled = false;
  }

  /** The one timeout that applies right now, if any. */
  private nextTimeout(): { at: number; error: () => Error } | undefined {
    const oldest = this.outstanding.values().next().value;
    if (oldest) {
      const ms = this.ctx.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      return {
        at: this.oldestSince + ms,
        error: () => new Error(`Peer ${this.label} timed out after ${ms}ms on piece ${oldest.piece.task.index}`),
      };
    }
    if (!this.conn.interested) {
      if (this.queue.isComplete && this.upload?.interested) {
        return undefined; // it's waiting for its turn to download from us
      }
      const ms = this.ctx.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      return {
        at: Math.max(this.notInterestedSince, this.upload?.lastSentAt ?? 0) + ms,
        error: () => new IdlePeerError(`Peer ${this.label} had nothing we need for ${ms}ms`),
      };
    }
    if (this.choked) {
      const ms = this.ctx.unchokeTimeoutMs ?? DEFAULT_UNCHOKE_TIMEOUT_MS;
      return {
        at: this.chokedSince + ms,
        error: () => new Error(`Peer ${this.label} did not unchoke us within ${ms}ms`),
      };
    }
    return undefined; // waiting for other workers' pieces or for our own writes
  }

  // --- Requesting --------------------------------------------------------------

  /** Sends a message; a failed write closes the connection, which the pending read reports. */
  private send(sending: Promise<void>): void {
    sending.catch(() => undefined);
  }

  private updateInterest(): void {
    if (!this.workChanged) {
      return;
    }
    const wanted = this.queue.wantsFrom(this.availability);
    if (wanted === this.conn.interested) {
      return;
    }
    if (wanted) {
      this.chokedSince = Date.now(); // a peer only considers unchoking us from now on
      this.send(this.conn.sendInterested());
    } else {
      this.notInterestedSince = Date.now();
      this.send(this.conn.sendNotInterested());
    }
  }

  private currentDepth(): number {
    const since = Date.now() - PIPELINE_WINDOW_MS;
    while (this.arrivals.length > 0 && (this.arrivals[0] as number) < since) {
      this.arrivals.shift();
    }
    return Math.min(this.maxDepth, this.peerReqq, MIN_PIPELINE_DEPTH + this.arrivals.length);
  }

  private fillPipeline(): void {
    if (this.choked || this.conn.choked) {
      return;
    }
    const depth = this.currentDepth();
    while (this.outstanding.size < depth) {
      const piece = this.pieceToRequest();
      if (!piece) {
        return;
      }
      const block = piece.nextBlock;
      const begin = block * BLOCK_SIZE;
      piece.blocks[block] = BlockState.Requested;
      advance(piece);
      if (this.outstanding.size === 0) {
        this.oldestSince = Date.now();
      }
      this.outstanding.set(this.blockKey(piece.task.index, block), { piece, block });
      this.send(this.conn.sendRequest(piece.task.index, begin, blockLengthAt(piece.task.length, begin)));
    }
  }

  /** A held piece with blocks left to request, or a newly taken one. */
  private pieceToRequest(): HeldPiece | undefined {
    for (const piece of this.held.values()) {
      if (piece.nextBlock < piece.blocks.length) {
        return piece;
      }
    }
    if (!this.workChanged) {
      return undefined;
    }
    // Enough pieces to fill the pipeline, plus the one that is partly received.
    const maxHeld = Math.ceil((this.maxDepth * BLOCK_SIZE) / this.ctx.pieceLength) + 1;
    if (this.held.size + this.writes.size >= maxHeld) {
      return undefined;
    }
    let duplicate = false;
    let task = this.queue.take(this.availability);
    if (!task && [...this.held.values()].every((p) => p.duplicate)) {
      task = this.queue.takeDuplicate(this.availability, (index) => this.held.has(index));
      duplicate = task !== undefined;
    }
    if (!task) {
      this.workChanged = false; // don't search again until something changes
      return undefined;
    }
    const count = blockCount(task.length);
    const {
      data = Buffer.alloc(task.length),
      sources = new Array<PeerAddress | undefined>(count).fill(undefined),
    } = this.queue.takeBlocks(task.index, this.conn.address) ?? {};
    const blocks = Uint8Array.from(sources, (source) => (source ? BlockState.Received : BlockState.Missing));
    const receivedCount = blocks.filter((state) => state === BlockState.Received).length;
    const piece: HeldPiece = { task, data, blocks, sources, nextBlock: 0, receivedCount, duplicate };
    advance(piece);
    this.held.set(task.index, piece);
    return piece;
  }

  /**
   * One number for a block of a piece, unique within the torrent: a numeric
   * `Map` key is cheaper than a string, and this runs for every block.
   */
  private blockKey(index: number, block: number): number {
    return index * this.blocksPerPiece + block;
  }

  private removeOutstanding(key: number): void {
    const wasOldest = this.outstanding.keys().next().value === key;
    this.outstanding.delete(key);
    if (wasOldest) {
      this.oldestSince = Date.now();
    }
  }

  /** Stops downloading pieces that another worker has finished (end-game), cancelling their requests. */
  private dropFinishedPieces(): void {
    if (!this.workChanged) {
      return;
    }
    for (const piece of this.held.values()) {
      const { index, length } = piece.task;
      if (!this.queue.isDone(index)) {
        continue;
      }
      for (let block = 0; block < piece.nextBlock; block += 1) {
        if (piece.blocks[block] === BlockState.Requested) {
          const begin = block * BLOCK_SIZE;
          this.removeOutstanding(this.blockKey(index, block));
          this.send(this.conn.sendCancel(index, begin, blockLengthAt(length, begin)));
        }
      }
      this.held.delete(index);
      // Blocks this peer sent for nothing; it got blocks from others with the piece.
      const { waste } = this.ctx;
      piece.sources.forEach((source, block) => {
        if (waste && source === this.conn.address) waste.bytes += blockLengthAt(length, block * BLOCK_SIZE);
      });
    }
  }

  /** Gives up every held piece (choke, failure, or the end of the session). */
  private releaseAll(): void {
    const pieces = [...this.held.values()];
    this.held.clear();
    this.outstanding.clear();
    pieces.forEach(({ task, data, sources }) => this.queue.requeue(task, { data, sources }));
  }

  // --- Receiving ---------------------------------------------------------------

  private handleMessage(msg: Message): void {
    // `Have` and `Bitfield` are already applied to `conn.bitfield`.
    switch (msg.id) {
      case MessageId.Choke:
        if (!this.choked) {
          this.choked = true;
          this.chokedSince = Date.now();
        }
        this.releaseAll(); // a choking peer discards our requests (BEP 3)
        break;
      case MessageId.Unchoke:
        this.choked = false;
        this.workChanged = true;
        break;
      case MessageId.Have: {
        const index = parseHave(msg);
        this.countPiece(index);
        // A piece we have already changes neither our interest nor what to request.
        if (!this.queue.isDone(index)) {
          this.workChanged = true;
        }
        break;
      }
      case MessageId.Bitfield:
        this.counted.forEach((_, index) => this.countPiece(index));
        this.workChanged = true;
        break;
      case MessageId.Piece:
        this.handleBlock(msg);
        break;
      case MessageId.Extended:
        this.handleExtended(msg.payload);
        break;
      case MessageId.Interested:
      case MessageId.NotInterested:
      case MessageId.Request:
      case MessageId.Cancel:
        this.upload?.handle(msg);
        break;
      default:
        break; // Port, unknown ids
    }
  }

  /** Keeps the queue's count of who has this piece up to date. */
  private countPiece(index: number): void {
    const has = this.conn.bitfield.hasPiece(index) ? 1 : 0;
    if (this.counted[index] !== has) {
      this.counted[index] = has;
      this.countedTotal += has ? 1 : -1;
      this.queue.countPeer(index, has ? 1 : -1);
    }
  }

  private handleBlock(msg: Message): void {
    const { index, begin, block: bytes } = parsePiece(msg);
    const block = begin / BLOCK_SIZE;
    const piece = this.held.get(index);
    // Ignore blocks we aren't waiting for: duplicates, unrequested offsets, and
    // late answers to requests dropped by a choke or a cancel.
    if (!piece || piece.blocks[block] !== BlockState.Requested) {
      if (this.ctx.waste) this.ctx.waste.bytes += bytes.length;
      return;
    }
    const expected = blockLengthAt(piece.task.length, begin);
    if (bytes.length !== expected) {
      throw new Error(
        `Peer ${this.label} sent ${bytes.length} bytes for block at ${begin} of piece ${index}, expected ${expected}`,
      );
    }
    bytes.copy(piece.data, begin);
    piece.blocks[block] = BlockState.Received;
    piece.sources[block] = this.conn.address;
    piece.receivedCount += 1;
    this.removeOutstanding(this.blockKey(index, block));
    this.upload?.addReceived(bytes.length);
    const now = Date.now();
    this.received.add(bytes.length, now);
    this.arrivals.push(now);
    if (this.arrivals.length > this.maxDepth) {
      this.arrivals.shift();
    }
    if (piece.receivedCount === piece.blocks.length) {
      this.finishPiece(piece);
    }
  }

  private finishPiece({ task, data, sources }: HeldPiece): void {
    this.held.delete(task.index);
    this.workChanged = true; // there may be room for another piece now
    if (!verifyPiece(data, task)) {
      if (this.ctx.waste) {
        this.ctx.waste.bytes += task.length;
        this.ctx.waste.corruptPieces += 1;
      }
      const { address } = this.conn;
      if (sources.some((source) => source !== undefined && !samePeer(source, address))) {
        this.queue.markSuspect(task.index, { data, sources });
        this.queue.requeue(task);
        this.ctx.log?.(
          `Piece ${task.index} failed SHA-1 verification; its blocks came from several peers, so it will be downloaded again from one`,
          'warning',
        );
        return;
      }
      this.queue.requeue(task);
      const failures = this.ctx.onCorrupt(address);
      this.ctx.log?.(
        `Piece ${task.index} from ${this.label} failed SHA-1 verification (${failures}/${MAX_HASH_FAILURES_PER_PEER})`,
        'warning',
      );
      if (failures >= MAX_HASH_FAILURES_PER_PEER) {
        throw new CorruptPeerError(`Peer ${this.label} sent ${failures} corrupt pieces`);
      }
      return;
    }
    if (!this.queue.claimVerified(task)) {
      if (this.ctx.waste) this.ctx.waste.bytes += task.length;
      return; // another worker's copy was first
    }
    for (const culprit of this.queue.findCulprits(task.index, data)) {
      const failures = this.ctx.onCorrupt(culprit);
      this.ctx.log?.(
        `Bad data in the earlier copy of piece ${task.index} came from ${formatPeer(culprit)} (${failures}/${MAX_HASH_FAILURES_PER_PEER})`,
        'warning',
      );
    }
    // Keep the pipeline moving while the piece is stored.
    const write: Promise<void> = this.ctx
      .onPiece(task, data)
      .catch(() => this.queue.requeue(task)) // the caller reports it and stops the download
      .then(() => {
        this.writes.delete(write);
        this.workChanged = true;
        this.wake();
      });
    this.writes.add(write);
  }

  // --- Extension protocol --------------------------------------------------------

  private sendExtendedHandshake(): void {
    if (!this.conn.supportsExtensions) {
      return;
    }
    const payload = encodeExtendedHandshake({
      pex: this.ctx.onPexPeers !== undefined,
      version: CLIENT_VERSION,
      reqq: ADVERTISED_REQUESTS,
      ...(this.ctx.listenPort !== undefined && { port: this.ctx.listenPort }),
    });
    this.send(this.conn.sendExtended(EXTENDED_HANDSHAKE_ID, payload));
  }

  /** Extended messages are optional extras, so a malformed one is ignored, not fatal. */
  private handleExtended(payload: Buffer): void {
    const extendedId = payload[0];
    const body = payload.subarray(1);
    try {
      if (extendedId === EXTENDED_HANDSHAKE_ID) {
        const handshake = parseExtendedHandshake(body);
        this.peerReqq = handshake.reqq ?? Infinity;
        this.clientVersion = handshake.version;
        const names = [...handshake.extensions.keys()].filter((name) => /^[\w-]{1,32}$/.test(name)).slice(0, 10).join(', ');
        this.ctx.log?.(
          `Peer ${this.label} is ${handshake.version ?? 'an unnamed client'} (extensions: ${names || 'none'})`,
          'info',
        );
      } else if (extendedId === UT_PEX_ID && this.ctx.onPexPeers) {
        const now = Date.now();
        if (now - this.lastPexAt < MIN_PEX_INTERVAL_MS) {
          return;
        }
        this.lastPexAt = now;
        // Only a peer on this machine can know about other peers on this machine.
        const local = isLoopbackIp(this.conn.address.ip);
        const peers = parsePex(body).filter((peer) => local || !isLoopbackIp(peer.ip));
        this.ctx.onPexPeers(peers);
      }
    } catch (err) {
      if (!this.warnedMalformed) {
        this.warnedMalformed = true;
        this.ctx.log?.(
          `Ignoring a malformed extension message from ${this.label}: ${errorMessage(err)}`,
          'info',
        );
      }
    }
  }
}

/** Moves `nextBlock` on to the next missing block. */
function advance(piece: HeldPiece): void {
  while (piece.nextBlock < piece.blocks.length && piece.blocks[piece.nextBlock] !== BlockState.Missing) {
    piece.nextBlock += 1;
  }
}

