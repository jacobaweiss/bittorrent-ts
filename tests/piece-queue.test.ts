import * as crypto from 'crypto';
import {
  BLOCK_SIZE,
  blockCount,
  blockLengthAt,
  buildPieceTasks,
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

/** Resolves on the next macrotask, after pending promise callbacks have run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  it('hands out pieces in order, only ones the peer has', async () => {
    const queue = new PieceWorkQueue(tasks(4));
    expect((await queue.next(only(2, 3)))?.index).toBe(2);
    expect((await queue.next(ALL))?.index).toBe(0);
    expect(queue.inFlightCount).toBe(2);
    expect(queue.pendingCount).toBe(2);
  });

  it('parks a waiter until a matching piece is requeued', async () => {
    const queue = new PieceWorkQueue(tasks(1));
    const first = (await queue.next(ALL)) as PieceTask;

    let second: PieceTask | undefined;
    void queue.next(ALL).then((t) => (second = t));
    await tick();
    expect(second).toBeUndefined(); // queue empty, piece in flight elsewhere

    queue.requeue(first);
    await tick();
    expect(second?.index).toBe(0);
  });

  it('wakes a waiter when the peer gains a piece', async () => {
    const queue = new PieceWorkQueue(tasks(2));
    const have = new Set<number>();
    let got: PieceTask | undefined;
    void queue.next({ hasPiece: (i) => have.has(i) }).then((t) => (got = t));
    await tick();
    expect(got).toBeUndefined();

    have.add(1);
    queue.notifyAvailabilityChanged();
    await tick();
    expect(got?.index).toBe(1);
  });

  it('only wakes waiters whose peer has the requeued piece', async () => {
    const queue = new PieceWorkQueue(tasks(1));
    const task = (await queue.next(ALL)) as PieceTask;
    let lacking: PieceTask | undefined | 'pending' = 'pending';
    let having: PieceTask | undefined | 'pending' = 'pending';
    void queue.next(NONE).then((t) => (lacking = t));
    void queue.next(ALL).then((t) => (having = t));

    queue.requeue(task);
    await tick();
    expect(lacking).toBe('pending');
    expect((having as unknown as PieceTask).index).toBe(0);
  });

  it('finishes once every piece is complete, releasing waiters with undefined', async () => {
    const queue = new PieceWorkQueue(tasks(2));
    const a = (await queue.next(ALL)) as PieceTask;
    const b = (await queue.next(ALL)) as PieceTask;
    const idle = queue.next(ALL);

    queue.complete(a);
    expect(queue.isFinished).toBe(false);
    queue.complete(b);
    expect(queue.isComplete).toBe(true);
    expect(queue.isFinished).toBe(true);
    await expect(idle).resolves.toBeUndefined();
    await expect(queue.whenFinished).resolves.toBeUndefined();
    expect(queue.finishedSignal.aborted).toBe(true);
    await expect(queue.next(ALL)).resolves.toBeUndefined();
  });

  it('abort releases waiters and stops handing out work', async () => {
    const queue = new PieceWorkQueue(tasks(2));
    const waiting = queue.next(NONE);
    queue.abort();
    await expect(waiting).resolves.toBeUndefined();
    await expect(queue.next(ALL)).resolves.toBeUndefined();
    expect(queue.isComplete).toBe(false);
    expect(queue.finishedSignal.aborted).toBe(true);
  });

  it('cancels a single wait via its signal', async () => {
    const queue = new PieceWorkQueue(tasks(1));
    const task = (await queue.next(ALL)) as PieceTask;
    const controller = new AbortController();
    const cancelled = queue.next(ALL, controller.signal);
    controller.abort();
    await expect(cancelled).resolves.toBeUndefined();

    // The cancelled waiter must not swallow a later requeue.
    queue.requeue(task);
    await expect(queue.next(ALL)).resolves.toMatchObject({ index: 0 });
  });

  it('ignores requeue of pieces that are not in flight and rejects bogus completes', async () => {
    const queue = new PieceWorkQueue(tasks(2));
    const task = (await queue.next(ALL)) as PieceTask;
    queue.complete(task);
    queue.requeue(task); // already complete: ignored
    expect(queue.pendingCount).toBe(1);
    expect(() => queue.complete(task)).toThrow(/not in flight/);
  });

  it('is immediately finished when empty', async () => {
    const queue = new PieceWorkQueue([]);
    expect(queue.isComplete).toBe(true);
    await expect(queue.next(ALL)).resolves.toBeUndefined();
  });
});
