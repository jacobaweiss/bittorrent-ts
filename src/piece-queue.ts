import * as crypto from 'crypto';
import { TorrentMetadata } from './torrent';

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

export interface PieceWorkQueueOptions {
  /** Let idle workers duplicate in-flight pieces once nothing is queued. Default `true`. */
  endGame?: boolean;
  /** Pieces we already have (a resumed download). */
  completed?: Iterable<number>;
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
  private readonly pending: PieceTask[];
  private readonly inFlight = new Map<number, InFlightPiece>();
  private readonly completed: Set<number>;
  private readonly listeners = new Set<() => void>();
  private readonly endGame: boolean;
  private finished = false;
  readonly total: number;

  constructor(tasks: PieceTask[], options: PieceWorkQueueOptions = {}) {
    this.completed = new Set(options.completed);
    this.pending = tasks.filter((task) => !this.completed.has(task.index));
    this.total = tasks.length;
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

  /** Takes the first queued piece the peer has, marking it in flight. */
  take(availability: PieceAvailability): PieceTask | undefined {
    const idx = this.pending.findIndex((task) => availability.hasPiece(task.index));
    if (idx === -1) {
      return undefined;
    }
    const [task] = this.pending.splice(idx, 1) as [PieceTask];
    this.inFlight.set(task.index, { task, holders: 1, verified: false });
    return task;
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
   * the back of the queue unless another worker still holds it.
   */
  requeue(task: PieceTask): void {
    const entry = this.inFlight.get(task.index);
    if (!entry) {
      return; // not in flight: already complete, requeued, or never taken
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
    this.notify();
  }
}
