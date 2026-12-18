import * as crypto from 'crypto';
import {
  BLOCK_SIZE,
  blockCount,
  blockLengthAt,
  buildPieceTasks,
  MAX_DUPLICATE_BYTES,
  pieceCount,
  pieceLengthAt,
  PieceTask,
  PieceWorkQueue,
  verifyPiece,
} from '../src/piece-queue';

const ALL = { hasPiece: () => true };
const NONE = { hasPiece: () => false };
const only = (...indices: number[]) => ({ hasPiece: (i: number) => indices.includes(i) });

function tasks(count: number, length = 100): PieceTask[] {
  return Array.from({ length: count }, (_, index) => ({ index, hash: Buffer.alloc(20), length }));
}

describe('piece and block length math', () => {
  it('gives every piece pieceLength except a shorter final piece', () => {
    // 100000 bytes / 32768 -> 3 full pieces + 1696 bytes
    expect(pieceCount(100000, 32768)).toBe(4);
    expect([0, 1, 2, 3].map((i) => pieceLengthAt(i, 100000, 32768))).toEqual([
      32768, 32768, 32768, 1696,
    ]);
  });

  it('handles totalLength an exact multiple of pieceLength', () => {
    expect(pieceCount(65536, 32768)).toBe(2);
    expect(pieceLengthAt(1, 65536, 32768)).toBe(32768);
  });

  it('handles totalLength smaller than pieceLength', () => {
    expect(pieceCount(1000, 262144)).toBe(1);
    expect(pieceLengthAt(0, 1000, 262144)).toBe(1000);
  });

  it('rejects out-of-range piece indices', () => {
    expect(() => pieceLengthAt(4, 100000, 32768)).toThrow(RangeError);
    expect(() => pieceLengthAt(-1, 100000, 32768)).toThrow(RangeError);
  });

  it('computes 16 KiB blocks with a shorter final block', () => {
    expect(BLOCK_SIZE).toBe(16384);
    expect(blockCount(32768)).toBe(2);
    expect(blockCount(1696)).toBe(1);
    expect(blockCount(40000)).toBe(3);
    expect(blockLengthAt(40000, 0)).toBe(16384);
    expect(blockLengthAt(40000, 32768)).toBe(7232);
    expect(blockLengthAt(1696, 0)).toBe(1696);
  });
});

describe('buildPieceTasks', () => {
  it('builds one task per piece with exact lengths', () => {
    const hashes = [1, 2, 3].map((n) => Buffer.alloc(20, n));
    expect(buildPieceTasks({ length: 70000, pieceLength: 32768, pieceHashes: hashes })).toEqual([
      { index: 0, hash: hashes[0], length: 32768 },
      { index: 1, hash: hashes[1], length: 32768 },
      { index: 2, hash: hashes[2], length: 4464 },
    ]);
  });

  it('rejects a hash count that does not match the length', () => {
    expect(() =>
      buildPieceTasks({ length: 70000, pieceLength: 32768, pieceHashes: [Buffer.alloc(20)] }),
    ).toThrow(/1 piece hashes but 3 pieces/);
  });
});

describe('verifyPiece', () => {
  const data = Buffer.from('piece data');
  const task = { index: 0, hash: crypto.createHash('sha1').update(data).digest(), length: data.length };

  it('accepts matching data', () => {
    expect(verifyPiece(data, task)).toBe(true);
  });

  it('rejects corrupted bytes and wrong lengths', () => {
    const corrupt = Buffer.from(data);
    corrupt[0] = (corrupt[0] as number) ^ 1;
    expect(verifyPiece(corrupt, task)).toBe(false);
    expect(verifyPiece(Buffer.concat([data, Buffer.alloc(1)]), task)).toBe(false);
  });
});

describe('PieceWorkQueue', () => {
  const nothingHeld = () => false;

  it('hands out pieces in order, only ones the peer has', () => {
    const queue = new PieceWorkQueue(tasks(4));
    expect(queue.take(only(2, 3))?.index).toBe(2);
    expect(queue.take(ALL)?.index).toBe(0);
    expect(queue.take(NONE)).toBeUndefined();
    expect(queue.inFlightCount).toBe(2);
    expect(queue.pendingCount).toBe(2);
  });

  it('tells listeners when a piece is requeued, and hands it out again', () => {
    const queue = new PieceWorkQueue(tasks(1));
    const first = queue.take(ALL) as PieceTask;
    expect(queue.take(ALL)).toBeUndefined(); // in flight elsewhere
    const seen: number[] = [];
    const unsubscribe = queue.onChange(() => seen.push(queue.pendingCount));

    queue.requeue(first);
    expect(seen).toEqual([1]);
    expect(queue.take(ALL)?.index).toBe(0);
    unsubscribe();
    queue.requeue(first);
    expect(seen).toEqual([1]);
  });

  it('finishes once every piece is complete', () => {
    const queue = new PieceWorkQueue(tasks(2));
    const a = queue.take(ALL) as PieceTask;
    const b = queue.take(ALL) as PieceTask;
    let changes = 0;
    queue.onChange(() => (changes += 1));

    queue.complete(a);
    expect(queue.isFinished).toBe(false);
    queue.complete(b);
    expect(queue.isComplete).toBe(true);
    expect(queue.isFinished).toBe(true);
    expect(changes).toBe(2);
    expect(queue.take(ALL)).toBeUndefined();
  });

  it('abort notifies listeners once and stops handing out work', () => {
    const queue = new PieceWorkQueue(tasks(2));
    let changes = 0;
    queue.onChange(() => (changes += 1));
    queue.abort();
    queue.abort();
    expect(changes).toBe(1);
    expect(queue.take(ALL)).toBeUndefined();
    expect(queue.wantsFrom(ALL)).toBe(false);
    expect(queue.isComplete).toBe(false);
    expect(queue.isFinished).toBe(true);
  });

  it('ignores requeue of pieces that are not in flight and rejects bogus completes', () => {
    const queue = new PieceWorkQueue(tasks(2));
    const task = queue.take(ALL) as PieceTask;
    queue.complete(task);
    queue.requeue(task); // already complete: ignored
    expect(queue.pendingCount).toBe(1);
    expect(() => queue.complete(task)).toThrow(/not in flight/);
  });

  it('is immediately finished when empty', () => {
    const queue = new PieceWorkQueue([]);
    expect(queue.isComplete).toBe(true);
    expect(queue.isFinished).toBe(true);
  });

  it('wants a peer that has a queued or in-flight piece, not one with only complete pieces', () => {
    const queue = new PieceWorkQueue(tasks(3));
    const first = queue.take(ALL) as PieceTask;
    expect(queue.wantsFrom(only(0))).toBe(true); // in flight
    expect(queue.wantsFrom(only(2))).toBe(true); // queued
    queue.complete(first);
    expect(queue.wantsFrom(only(0))).toBe(false);
  });

  describe('end-game duplicates', () => {
    it('gives none while anything is queued, or when turned off', () => {
      const queue = new PieceWorkQueue(tasks(2));
      queue.take(ALL);
      expect(queue.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
      const off = new PieceWorkQueue(tasks(1), { endGame: false });
      off.take(ALL);
      expect(off.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
    });

    it('spreads duplicates over the pieces with fewest holders, up to 3 each', () => {
      const queue = new PieceWorkQueue(tasks(2));
      queue.take(ALL);
      queue.take(ALL);
      const given = Array.from({ length: 5 }, () => queue.takeDuplicate(ALL, nothingHeld)?.index);
      expect(given).toEqual([0, 1, 0, 1, undefined]);
    });

    it('skips pieces the caller holds, the peer lacks, or that are already verified', () => {
      const queue = new PieceWorkQueue(tasks(3));
      const [a] = [queue.take(ALL), queue.take(ALL), queue.take(ALL)] as PieceTask[];
      expect(queue.claimVerified(a as PieceTask)).toBe(true);
      expect(queue.takeDuplicate(ALL, (i) => i === 1)?.index).toBe(2);
      expect(queue.takeDuplicate(only(0), nothingHeld)).toBeUndefined();
    });

    it('limits the total bytes duplicated, but always allows one piece', () => {
      const queue = new PieceWorkQueue(tasks(2, MAX_DUPLICATE_BYTES + 1));
      queue.take(ALL);
      queue.take(ALL);
      expect(queue.takeDuplicate(ALL, nothingHeld)?.index).toBe(0);
      expect(queue.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
    });

    it('requeues a piece only when its last holder gives it up, and lets one copy win', () => {
      const queue = new PieceWorkQueue(tasks(1));
      const task = queue.take(ALL) as PieceTask;
      queue.takeDuplicate(ALL, nothingHeld);
      queue.requeue(task);
      expect(queue.pendingCount).toBe(0);
      queue.takeDuplicate(ALL, nothingHeld);

      expect(queue.claimVerified(task)).toBe(true);
      expect(queue.isDone(0)).toBe(true);
      expect(queue.claimVerified(task)).toBe(false);
      queue.complete(task);
      expect(queue.claimVerified(task)).toBe(false);
    });
  });
});
