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

interface Waiter {
  availability: PieceAvailability;
  resolve: (task: PieceTask | undefined) => void;
  cleanup: () => void;
}

/**
 * Shared queue of pieces still to download: the Node equivalent of the Go
 * plan's buffered `workQueue` channel.
 *
 * `next()` hands a worker a piece its peer has, or waits (without polling)
 * until one is requeued or the peer announces new pieces. It resolves
 * `undefined` only once every piece is complete or the queue is aborted, so a
 * worker never exits just because other workers currently hold the remaining
 * pieces.
 */
export class PieceWorkQueue {
  private readonly pending: PieceTask[];
  private readonly inFlight = new Set<number>();
  private readonly completed = new Set<number>();
  private readonly waiters: Waiter[] = [];
  private finished = false;
  readonly total: number;
  private resolveFinished!: () => void;
  private readonly finishController = new AbortController();
  /** Resolves once every piece is complete or the queue is aborted. */
  readonly whenFinished: Promise<void>;

  /**
   * Aborted once every piece is complete or the queue is aborted. Prefer this
   * over `whenFinished` for repeated waits: listeners can be removed.
   */
  get finishedSignal(): AbortSignal {
    return this.finishController.signal;
  }

  constructor(tasks: PieceTask[]) {
    this.pending = [...tasks];
    this.total = tasks.length;
    this.whenFinished = new Promise((resolve) => (this.resolveFinished = resolve));
    if (this.total === 0) {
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

  /** `true` once complete or aborted; `next()` then always resolves `undefined`. */
  get isFinished(): boolean {
    return this.finished;
  }

  /**
   * Resolves with a queued piece the peer has, marking it in flight. Waits if
   * none is available. Resolves `undefined` when the queue finishes or
   * `signal` aborts.
   */
  next(availability: PieceAvailability, signal?: AbortSignal): Promise<PieceTask | undefined> {
    if (this.finished || signal?.aborted) {
      return Promise.resolve(undefined);
    }
    const task = this.take(availability);
    if (task) {
      return Promise.resolve(task);
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.removeWaiter(waiter);
        resolve(undefined);
      };
      const waiter: Waiter = {
        availability,
        resolve,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** Returns an in-flight piece to the back of the queue (failed or abandoned). */
  requeue(task: PieceTask): void {
    if (!this.inFlight.delete(task.index)) {
      return; // not in flight: already complete, requeued, or never taken
    }
    if (this.finished) {
      return;
    }
    this.pending.push(task);
    this.wakeWaiters();
  }

  /** Marks an in-flight piece as done. */
  complete(task: PieceTask): void {
    if (!this.inFlight.delete(task.index)) {
      throw new Error(`Piece ${task.index} completed but was not in flight`);
    }
    this.completed.add(task.index);
    if (this.isComplete) {
      this.finish();
    }
  }

  /** Call when a peer's availability grows (e.g. after a `Have`), to wake its waiter. */
  notifyAvailabilityChanged(): void {
    this.wakeWaiters();
  }

  /** Stops the queue: all current and future `next()` calls resolve `undefined`. */
  abort(): void {
    this.finish();
  }

  private take(availability: PieceAvailability): PieceTask | undefined {
    const idx = this.pending.findIndex((task) => availability.hasPiece(task.index));
    if (idx === -1) {
      return undefined;
    }
    const [task] = this.pending.splice(idx, 1) as [PieceTask];
    this.inFlight.add(task.index);
    return task;
  }

  private wakeWaiters(): void {
    for (const waiter of [...this.waiters]) {
      if (this.pending.length === 0) {
        break;
      }
      const task = this.take(waiter.availability);
      if (task) {
        this.removeWaiter(waiter);
        waiter.cleanup();
        waiter.resolve(task);
      }
    }
  }

  private removeWaiter(waiter: Waiter): void {
    const idx = this.waiters.indexOf(waiter);
    if (idx !== -1) {
      this.waiters.splice(idx, 1);
    }
  }

  private finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.pending.length = 0;
    for (const waiter of this.waiters.splice(0)) {
      waiter.cleanup();
      waiter.resolve(undefined);
    }
    this.resolveFinished();
    this.finishController.abort();
  }
}
