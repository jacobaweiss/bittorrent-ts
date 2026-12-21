import * as crypto from 'crypto';
import { Bitfield } from './bitfield';
import { TorrentMetadata } from './torrent';
import { PeerAddress } from './tracker';

/** Standard block size requested from peers (16 KiB). */
export const BLOCK_SIZE = 16384;

export interface PieceTask {
  index: number;
  /** Expected 20-byte SHA-1 of the piece. */
  hash: Buffer;
  /** Exact byte length of this piece (the last piece may be shorter). */
  length: number;
}

/** Anything that can say whether a peer has a piece, e.g. a `Bitfield`. */
export interface PieceAvailability {
  hasPiece(index: number): boolean;
}

/** Number of pieces needed for `totalLength` bytes. */
export function pieceCount(totalLength: number, pieceLength: number): number {
  return Math.ceil(totalLength / pieceLength);
}

/** Exact byte length of piece `index`: `pieceLength`, except a shorter final piece. */
export function pieceLengthAt(index: number, totalLength: number, pieceLength: number): number {
  const count = pieceCount(totalLength, pieceLength);
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError(`Piece index ${index} out of range (0..${count - 1})`);
  }
  const begin = index * pieceLength;
  return Math.min(pieceLength, totalLength - begin);
}

/** Byte length of the block starting at `begin` within a piece of `pieceLen` bytes. */
export function blockLengthAt(pieceLen: number, begin: number): number {
  return Math.min(BLOCK_SIZE, pieceLen - begin);
}

/** Number of blocks in a piece of `pieceLen` bytes. */
export function blockCount(pieceLen: number): number {
  return Math.ceil(pieceLen / BLOCK_SIZE);
}

/** Builds one `PieceTask` per piece, validating that the hash count matches the length. */
export function buildPieceTasks(
  torrent: Pick<TorrentMetadata, 'length' | 'pieceLength' | 'pieceHashes'>,
): PieceTask[] {
  const count = pieceCount(torrent.length, torrent.pieceLength);
  if (torrent.pieceHashes.length !== count) {
    throw new Error(
      `Torrent has ${torrent.pieceHashes.length} piece hashes but ${count} pieces ` +
        `(${torrent.length} bytes / ${torrent.pieceLength}-byte pieces)`,
    );
  }
  return torrent.pieceHashes.map((hash, index) => ({
    index,
    hash,
    length: pieceLengthAt(index, torrent.length, torrent.pieceLength),
  }));
}

/** Returns whether `data` has the task's exact length and SHA-1 hash. */
export function verifyPiece(data: Buffer, task: PieceTask): boolean {
  if (data.length !== task.length) {
    return false;
  }
  const actual = crypto.createHash('sha1').update(data).digest();
  return Buffer.compare(actual, task.hash) === 0;
}

/** Most workers that may hold one piece at once during end-game. */
export const MAX_PIECE_HOLDERS = 3;
/** Most bytes of duplicate pieces requested at once during end-game. */
export const MAX_DUPLICATE_BYTES = 32 * 1024 * 1024;

/** This many pieces are picked at random before rarest-first starts. */
export const RANDOM_FIRST_PIECES = 4;
/** Most bytes kept for partly downloaded pieces that nobody is working on. */
export const MAX_PARTIAL_BYTES = 64 * 1024 * 1024;

/** A partly downloaded piece. */
export interface PieceBlocks {
  /** As long as the piece. */
  data: Buffer;
  /** For each block, the peer it came from, or `undefined` if it's missing. */
  sources: Array<PeerAddress | undefined>;
}

function countBlocks(blocks: PieceBlocks): number {
  return blocks.sources.filter((source) => source !== undefined).length;
}

/** Same address and port. Addresses are normalized when parsed, so comparing them as text is enough. */
export function samePeer(a: PeerAddress, b: PeerAddress): boolean {
  return a === b || (a.ip === b.ip && a.port === b.port);
}

export interface PieceWorkQueueOptions {
  /** Let idle workers duplicate in-flight pieces once nothing is queued. Default `true`. */
  endGame?: boolean;
  /** Pieces we already have (a resumed download). */
  completed?: Iterable<number>;
  /** Returns a number from 0 up to 1. Default `Math.random`. */
  random?: () => number;
}

interface InFlightPiece {
  task: PieceTask;
  /** Workers downloading it now: 1, or more during end-game. */
  holders: number;
  /** A worker has a verified copy and is storing it, so the others should stop. */
  verified: boolean;
}

/**
 * Shared queue of pieces still to download: the Node equivalent of the Go
 * plan's buffered `workQueue` channel.
 *
 * Workers take pieces synchronously with `take()` (and `takeDuplicate()` at
 * the end of a download). When there is nothing for them they wait for an
 * `onChange` event, so nobody polls.
 */
export class PieceWorkQueue {
  /** In random order, except that requeued pieces go to the back. */
  private readonly pending: PieceTask[];
  /** How many connected peers have each piece. */
  private readonly peerCounts: Uint32Array;
  /** Blocks of pieces that were given up halfway, oldest first. */
  private readonly partials = new Map<number, PieceBlocks>();
  private partialBytes = 0;
  /** Failed copies of pieces that had blocks from several peers. */
  private readonly suspects = new Map<number, PieceBlocks>();
  private readonly inFlight = new Map<number, InFlightPiece>();
  private readonly completed: Set<number>;
  /** The same as `completed`, kept as a bitfield for the piece map. */
  readonly have: Bitfield;
  private readonly listeners = new Set<() => void>();
  private readonly endGame: boolean;
  private finished = false;
  readonly total: number;

  constructor(tasks: PieceTask[], options: PieceWorkQueueOptions = {}) {
    this.completed = new Set(options.completed);
    this.pending = tasks.filter((task) => !this.completed.has(task.index));
    shuffle(this.pending, options.random ?? Math.random);
    this.total = tasks.length;
    this.have = Bitfield.createEmpty(this.total);
    this.completed.forEach((index) => this.have.setPiece(index));
    this.peerCounts = new Uint32Array(this.total);
    this.endGame = options.endGame ?? true;
    if (this.isComplete) {
      this.finish();
    }
  }

  get completedCount(): number {
    return this.completed.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Pieces being downloaded, or partly downloaded and set aside, in no particular order. */
  inProgress(): number[] {
    const indices = [...this.inFlight.keys()];
    for (const index of this.partials.keys()) {
      if (!this.inFlight.has(index)) indices.push(index);
    }
    return indices;
  }

  /** `true` once every piece is complete. */
  get isComplete(): boolean {
    return this.completed.size === this.total;
  }

  /** `true` once complete or aborted; nothing is handed out any more. */
  get isFinished(): boolean {
    return this.finished;
  }

  /** Whether the piece needs no more downloading: complete, or verified and being stored. */
  isDone(index: number): boolean {
    return this.completed.has(index) || this.inFlight.get(index)?.verified === true;
  }

  /** Whether the peer has any piece that isn't complete yet, queued or in flight. */
  wantsFrom(availability: PieceAvailability): boolean {
    if (this.finished) {
      return false;
    }
    if (this.pending.some((task) => availability.hasPiece(task.index))) {
      return true;
    }
    for (const index of this.inFlight.keys()) {
      if (availability.hasPiece(index)) {
        return true;
      }
    }
    return false;
  }

  /** A peer turned out to have the piece (`1`), or it left (`-1`). */
  countPeer(index: number, change: 1 | -1): void {
    this.peerCounts[index] = (this.peerCounts[index] as number) + change;
  }

  /**
   * Takes a queued piece the peer has, marking it in flight. A piece that is
   * partly downloaded comes first. Then the first few are picked at random, so
   * that we soon have something whole; after that, the one fewest connected
   * peers have, with ties broken at random.
   */
  take(availability: PieceAvailability): PieceTask | undefined {
    const at = this.choosePending(availability);
    if (at === -1) {
      return undefined;
    }
    const [task] = this.pending.splice(at, 1) as [PieceTask];
    this.inFlight.set(task.index, { task, holders: 1, verified: false });
    return task;
  }

  private choosePending(availability: PieceAvailability): number {
    for (const index of this.partials.keys()) {
      if (!this.inFlight.has(index) && availability.hasPiece(index)) {
        return this.pending.findIndex((task) => task.index === index);
      }
    }
    const random = this.completed.size + this.inFlight.size < RANDOM_FIRST_PIECES;
    let best = -1;
    let bestCount = Infinity;
    // `pending` is in random order, so the first of several equally rare pieces is a random one.
    for (let at = 0; at < this.pending.length; at += 1) {
      const { index } = this.pending[at] as PieceTask;
      const count = this.peerCounts[index] as number;
      if (count < bestCount && availability.hasPiece(index)) {
        best = at;
        bestCount = count;
        if (random || count <= 1) {
          break; // it can't get any rarer
        }
      }
    }
    return best;
  }

  /**
   * The blocks already received of a piece that was just taken, if any. The
   * caller owns them from now on. A suspect piece has to come from one peer,
   * so only the peer that sent its blocks so far (`source`) gets them.
   */
  takeBlocks(index: number, source: PeerAddress): PieceBlocks | undefined {
    const blocks = this.partials.get(index);
    if (!blocks || (this.suspects.has(index) && !blocks.sources.every((s) => s === undefined || samePeer(s, source)))) {
      return undefined;
    }
    this.partials.delete(index);
    this.partialBytes -= blocks.data.length;
    return blocks;
  }

  private keepBlocks(index: number, blocks: PieceBlocks): void {
    const existing = this.partials.get(index);
    if (existing && this.suspects.has(index)) {
      if (countBlocks(existing) >= countBlocks(blocks)) {
        return; // from different peers: they can't be combined
      }
      this.partialBytes -= existing.data.length;
    } else if (existing) {
      // Another worker gave up its own copy of the piece earlier (end-game).
      blocks.sources.forEach((source, block) => {
        if (source !== undefined && existing.sources[block] === undefined) {
          const begin = block * BLOCK_SIZE;
          blocks.data.copy(existing.data, begin, begin, begin + BLOCK_SIZE);
          existing.sources[block] = source;
        }
      });
      return;
    }
    this.partials.set(index, blocks);
    this.partialBytes += blocks.data.length;
    for (const [oldest, { data }] of this.partials) {
      if (this.partialBytes <= MAX_PARTIAL_BYTES || oldest === index) {
        break;
      }
      this.partials.delete(oldest);
      this.partialBytes -= data.length;
    }
  }

  /**
   * A piece put together from several peers' blocks failed its hash check, so
   * one of them sent bad data. From now on the piece is only accepted whole
   * from one peer. `failed` is kept to compare with the good copy.
   */
  markSuspect(index: number, failed: PieceBlocks): void {
    if (!this.suspects.has(index)) {
      this.suspects.set(index, failed);
    }
  }

  /**
   * With a verified copy of a suspect piece: returns the peers whose blocks in
   * the failed one were wrong. Empty for any other piece.
   */
  findCulprits(index: number, good: Buffer): PeerAddress[] {
    const failed = this.suspects.get(index);
    this.suspects.delete(index);
    const culprits: PeerAddress[] = [];
    failed?.sources.forEach((source, block) => {
      const begin = block * BLOCK_SIZE;
      const same = failed.data.subarray(begin, begin + BLOCK_SIZE).equals(good.subarray(begin, begin + BLOCK_SIZE));
      if (!same && source !== undefined && !culprits.some((c) => samePeer(c, source))) {
        culprits.push(source);
      }
    });
    return culprits;
  }

  /**
   * End-game: once nothing is queued, hands a piece another worker is already
   * downloading to one more worker, preferring the piece with the fewest
   * holders, then the one taken longest ago. `isHeld` says which pieces the
   * caller already holds.
   */
  takeDuplicate(availability: PieceAvailability, isHeld: (index: number) => boolean): PieceTask | undefined {
    if (!this.endGame || this.finished || this.pending.length > 0) {
      return undefined;
    }
    let best: InFlightPiece | undefined;
    let duplicateBytes = 0;
    for (const entry of this.inFlight.values()) {
      const { task, holders } = entry;
      duplicateBytes += (holders - 1) * task.length;
      if (
        holders < (best?.holders ?? MAX_PIECE_HOLDERS) &&
        !entry.verified &&
        availability.hasPiece(task.index) &&
        !isHeld(task.index)
      ) {
        best = entry;
      }
    }
    // One duplicate is always allowed, however large the pieces are.
    if (!best || (duplicateBytes > 0 && duplicateBytes + best.task.length > MAX_DUPLICATE_BYTES)) {
      return undefined;
    }
    best.holders += 1;
    return best.task;
  }

  /**
   * One worker gives up an in-flight piece (failed or abandoned). It goes to
   * the back of the queue unless another worker still holds it. `blocks` is
   * what the worker received, for the next one to continue from.
   */
  requeue(task: PieceTask, blocks?: PieceBlocks): void {
    const entry = this.inFlight.get(task.index);
    if (!entry) {
      return; // not in flight: already complete, requeued, or never taken
    }
    if (blocks && !entry.verified && !this.finished && blocks.sources.some((source) => source !== undefined)) {
      this.keepBlocks(task.index, blocks);
    }
    entry.holders -= 1;
    if (entry.holders === 0) {
      this.inFlight.delete(task.index);
      if (!this.finished) {
        this.pending.push(task);
      }
    }
    this.notify();
  }

  /**
   * A worker has a verified copy of an in-flight piece and will store it.
   * Returns `false` if another worker got there first, so that each piece is
   * stored only once.
   */
  claimVerified(task: PieceTask): boolean {
    const entry = this.inFlight.get(task.index);
    if (!entry || entry.verified) {
      return false;
    }
    entry.verified = true;
    const partial = this.partials.get(task.index);
    if (partial) {
      this.partials.delete(task.index);
      this.partialBytes -= partial.data.length;
    }
    if (entry.holders > 1) {
      this.notify();
    }
    return true;
  }

  /** Marks an in-flight piece as done, for every worker holding it. */
  complete(task: PieceTask): void {
    if (!this.inFlight.delete(task.index)) {
      throw new Error(`Piece ${task.index} completed but was not in flight`);
    }
    this.completed.add(task.index);
    this.have.setPiece(task.index);
    if (this.isComplete) {
      this.finish();
    } else {
      this.notify();
    }
  }

  /**
   * Calls `listener` whenever a piece is requeued, duplicated work becomes unnecessary,
   * or a piece completes, and when the
   * queue finishes. Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stops the queue: nothing more is handed out. */
  abort(): void {
    this.finish();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.pending.length = 0;
    this.partials.clear();
    this.suspects.clear();
    this.notify();
  }
}

function shuffle(items: unknown[], random: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}
