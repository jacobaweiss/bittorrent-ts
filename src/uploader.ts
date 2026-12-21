import { setTimeout as sleep } from 'timers/promises';
import { Bitfield } from './bitfield';
import { Log } from './log';
import { Message, MessageId, parseRequest } from './message';
import { RateMeter } from './peer-detail';
import { pieceCount, pieceLengthAt } from './piece-queue';
import { errorMessage } from './errors';

/** Interested peers we upload to at once, chosen by how much they give us. */
export const DEFAULT_UPLOAD_SLOTS = 4;
/** How often the slots are handed out again. */
export const DEFAULT_RECHOKE_MS = 10_000;
/** The extra slot moves on to another peer every this many rounds (30 s). */
const ROTATE_EVERY = 3;
/** Largest block we send. Other clients drop a peer that asks for more. */
export const MAX_REQUEST_LENGTH = 128 * 1024;
/** Requests we tell peers they may have outstanding (`reqq`). */
export const ADVERTISED_REQUESTS = 256;
/** Requests kept per peer; any beyond this are ignored. */
export const MAX_QUEUED_REQUESTS = 512;
/** The upload limit may be exceeded by this much time's worth after a pause. */
const BURST_MS = 100;

/** Keeps uploads within a number of bytes per second. One can be shared by several torrents. */
export class RateLimiter {
  /** When the limit allows the next block. */
  private nextSendAt = 0;

  constructor(readonly bytesPerSecond: number) {
    if (!(bytesPerSecond > 0)) {
      throw new RangeError(`Invalid upload limit: ${bytesPerSecond}`);
    }
  }

  /** Waits until the limit allows `bytes` more. */
  async wait(bytes: number, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const at = Math.max(this.nextSendAt, now - BURST_MS);
    this.nextSendAt = at + (bytes / this.bytesPerSecond) * 1000;
    if (at > now) {
      await sleep(at - now, undefined, { signal });
    }
  }
}

/** The part of `PeerConnection` that uploading needs. */
export interface UploadConnection {
  sendBitfield(bits: Buffer): Promise<void>;
  sendHave(index: number): Promise<void>;
  sendChoke(): Promise<void>;
  sendUnchoke(): Promise<void>;
  sendBlock(index: number, begin: number, block: Buffer): Promise<void>;
}

export interface UploaderOptions {
  totalLength: number;
  pieceLength: number;
  /** Pieces we have from the start. */
  have: Iterable<number>;
  /** Reads part of a piece we have. `undefined` if it's not there after all. */
  read: (index: number, begin: number, length: number) => Promise<Buffer | undefined>;
  /** Whether we have everything. The best peers are then those that take data fastest. */
  isSeeding: () => boolean;
  /** Bytes per second for all peers together, or a limiter shared with other torrents. Default: no limit. */
  limit?: number | RateLimiter;
  slots?: number;
  rechokeMs?: number;
  /** Called with the size of every block sent. */
  onUpload?: (bytes: number) => void;
  log?: Log;
}

interface QueuedRequest {
  index: number;
  begin: number;
  length: number;
}

/** Uploading to one connected peer. */
export interface UploadPeer {
  /** Whether the peer wants something we have. */
  readonly interested: boolean;
  /** When we last sent it a block (ms since epoch), or 0. */
  readonly lastSentAt: number;
  /** Whether we're choking it. */
  readonly choked: boolean;
  /** Whether it has the rotating extra slot. */
  readonly optimistic: boolean;
  /** What we sent it, for the peer list. */
  readonly uploaded: RateMeter;
  /** Handles `Interested`, `NotInterested`, `Request`, and `Cancel`. */
  handle(msg: Message): void;
  /** The peer sent us this much of what we asked for. */
  addReceived(bytes: number): void;
  /** The connection is over. */
  close(): void;
}

/**
 * Shares what we have with the peers we're connected to. It tells them which
 * pieces those are, decides who may download (tit for tat, BEP 3), and
 * answers their requests from disk within the upload limit.
 *
 * Up to `slots` interested peers are unchoked: those that gave us the most
 * lately. One more slot rotates among the rest, so that newcomers get a
 * chance and we find better peers.
 */
export class Uploader {
  private readonly peers = new Set<Peer>();
  private readonly have: Bitfield;
  private readonly total: number;
  private readonly slots: number;
  private optimistic: Peer | undefined;
  private timer: NodeJS.Timeout | undefined;
  private round = 0;
  private readonly limiter: RateLimiter | undefined;
  private warnedRead = false;

  constructor(private readonly options: UploaderOptions) {
    this.total = pieceCount(options.totalLength, options.pieceLength);
    this.have = Bitfield.createEmpty(this.total);
    for (const index of options.have) {
      this.have.setPiece(index);
    }
    this.slots = options.slots ?? DEFAULT_UPLOAD_SLOTS;
    const { limit } = options;
    this.limiter = typeof limit === 'number' ? new RateLimiter(limit) : limit;
  }

  /** Registers a new connection, and sends it our `Bitfield`. Nothing may be sent to it before this. */
  add(conn: UploadConnection): UploadPeer {
    const peer = new Peer(this, conn);
    this.peers.add(peer);
    if (this.have.buffer.some((byte) => byte !== 0)) {
      peer.send(conn.sendBitfield(Buffer.from(this.have.buffer))); // a copy, since ours changes
    }
    this.timer ??= setInterval(() => this.nextRound(), this.options.rechokeMs ?? DEFAULT_RECHOKE_MS);
    return peer;
  }

  /** A piece is verified and on disk: tells every peer. */
  addPiece(index: number): void {
    this.have.setPiece(index);
    this.peers.forEach((peer) => peer.send(peer.conn.sendHave(index)));
  }

  close(): void {
    clearInterval(this.timer);
    this.peers.forEach((peer) => peer.close());
  }

  /** @internal */
  isOptimistic(peer: Peer): boolean {
    return this.optimistic === peer;
  }

  /** @internal */
  remove(peer: Peer): void {
    this.peers.delete(peer);
    if (this.optimistic === peer) {
      this.optimistic = undefined;
    }
    this.fillSlots();
  }

  /** Whether we can serve the request. Checked before anything is read. @internal */
  isValid({ index, begin, length }: QueuedRequest): boolean {
    return (
      length > 0 &&
      length <= MAX_REQUEST_LENGTH &&
      this.have.hasPiece(index) &&
      begin + length <= pieceLengthAt(index, this.options.totalLength, this.options.pieceLength)
    );
  }

  // --- Choosing whom to upload to ------------------------------------------------

  private nextRound(): void {
    const seeding = this.options.isSeeding();
    for (const peer of this.peers) {
      peer.score = seeding ? peer.sent : peer.received;
      peer.sent = 0;
      peer.received = 0;
    }
    this.round += 1;
    this.assignSlots(this.round % ROTATE_EVERY === 0);
  }

  /** Gives out free slots at once, rather than in the next round. @internal */
  fillSlots(): void {
    let unchoked = 0;
    let waiting = false;
    for (const peer of this.peers) {
      unchoked += peer.choked ? 0 : 1;
      waiting ||= peer.choked && peer.interested;
    }
    if (waiting && unchoked <= this.slots) {
      this.assignSlots(false);
    }
  }

  private assignSlots(rotate: boolean): void {
    const interested = [...this.peers].filter((peer) => peer.interested);
    // Among equals, stay with whoever has a slot already.
    interested.sort((a, b) => b.score - a.score || Number(a.choked) - Number(b.choked));
    const chosen = new Set(interested.slice(0, this.slots));
    const rest = interested.slice(this.slots);
    if (rotate || !this.optimistic || !rest.includes(this.optimistic)) {
      const others = rest.filter((peer) => peer !== this.optimistic);
      const candidates = others.length > 0 ? others : rest;
      this.optimistic = candidates[Math.floor(Math.random() * candidates.length)];
    }
    if (this.optimistic) {
      chosen.add(this.optimistic);
    }
    // Choke first, so there are never more than the slots allow.
    this.peers.forEach((peer) => !chosen.has(peer) && peer.setChoked(true));
    chosen.forEach((peer) => peer.setChoked(false));
  }

  // --- Sending -----------------------------------------------------------------

  /** Waits until the upload limit allows `bytes` more. @internal */
  async waitForBandwidth(bytes: number, signal: AbortSignal): Promise<void> {
    await this.limiter?.wait(bytes, signal);
  }

  /** @internal */
  async read({ index, begin, length }: QueuedRequest): Promise<Buffer | undefined> {
    try {
      const block = await this.options.read(index, begin, length);
      if (block) {
        return block;
      }
      throw new Error('the file is too short');
    } catch (err) {
      if (!this.warnedRead) {
        this.warnedRead = true;
        this.options.log?.(`Could not read piece ${index} to upload it: ${errorMessage(err)}`, 'warning');
      }
      return undefined;
    }
  }

  /** @internal */
  uploaded(bytes: number): void {
    this.options.onUpload?.(bytes);
  }
}

class Peer implements UploadPeer {
  interested = false;
  lastSentAt = 0;
  /** Whether we're choking the peer. */
  choked = true;
  /** Bytes exchanged in this round, and the rank from the last one. */
  sent = 0;
  received = 0;
  score = 0;
  readonly uploaded = new RateMeter();
  private queue: QueuedRequest[] = [];
  private sending = false;
  private readonly controller = new AbortController();

  constructor(
    private readonly uploader: Uploader,
    readonly conn: UploadConnection,
  ) {}

  /** A failed write closes the connection, which its reader reports. */
  send(sending: Promise<void>): void {
    sending.catch(() => undefined);
  }

  get optimistic(): boolean {
    return this.uploader.isOptimistic(this);
  }

  handle(msg: Message): void {
    switch (msg.id) {
      case MessageId.Interested:
        this.interested = true;
        this.uploader.fillSlots();
        break;
      case MessageId.NotInterested:
        this.interested = false;
        this.setChoked(true);
        this.uploader.fillSlots();
        break;
      case MessageId.Request: {
        const request = parseRequest(msg);
        // Requests while choked are normal: they crossed with our Choke.
        if (!this.choked && this.uploader.isValid(request) && this.queue.length < MAX_QUEUED_REQUESTS && this.find(request) === -1) {
          this.queue.push(request);
          void this.serve();
        }
        break;
      }
      case MessageId.Cancel: {
        // Same payload as a Request.
        const at = this.find(parseRequest({ id: MessageId.Request, payload: msg.payload }));
        if (at !== -1) {
          this.queue.splice(at, 1);
        }
        break;
      }
      default:
        break;
    }
  }

  addReceived(bytes: number): void {
    this.received += bytes;
  }

  close(): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort();
      this.queue = [];
      this.uploader.remove(this);
    }
  }

  setChoked(choked: boolean): void {
    if (choked === this.choked || this.controller.signal.aborted) {
      return;
    }
    this.choked = choked;
    if (choked) {
      this.queue = []; // the peer will ask again after the next Unchoke (BEP 3)
    }
    this.send(choked ? this.conn.sendChoke() : this.conn.sendUnchoke());
  }

  private find({ index, begin, length }: QueuedRequest): number {
    return this.queue.findIndex((r) => r.index === index && r.begin === begin && r.length === length);
  }

  /**
   * Answers the queued requests one after another. A request stays queued
   * until its block is sent, so a Cancel or Choke can still remove it.
   */
  private async serve(): Promise<void> {
    if (this.sending) {
      return;
    }
    this.sending = true;
    const { signal } = this.controller;
    try {
      for (let request = this.queue[0]; request; request = this.queue[0]) {
        await this.uploader.waitForBandwidth(request.length, signal);
        if (this.queue[0] !== request) {
          continue;
        }
        const block = await this.uploader.read(request);
        if (this.queue[0] !== request) {
          continue;
        }
        this.queue.shift();
        if (block) {
          await this.conn.sendBlock(request.index, request.begin, block); // resolves once the socket takes it
          this.sent += block.length;
          this.lastSentAt = Date.now();
          this.uploaded.add(block.length, this.lastSentAt);
          this.uploader.uploaded(block.length);
        }
      }
    } catch {
      // The connection has closed.
    } finally {
      this.sending = false;
    }
  }
}
