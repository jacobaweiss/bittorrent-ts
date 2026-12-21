import * as crypto from 'crypto';
import {
  BLOCK_SIZE,
  blockCount,
  blockLengthAt,
  buildPieceTasks,
  MAX_DUPLICATE_BYTES,
  MAX_PARTIAL_BYTES,
  PieceBlocks,
  pieceCount,
  pieceLengthAt,
  PieceTask,
  PieceWorkQueue,
  RANDOM_FIRST_PIECES,
  verifyPiece,
} from '../src/piece-queue';
import { PeerAddress } from '../src/tracker';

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

/** Makes the random order the original order. */
const inOrder = { random: () => 0.999999 };
const peer = (n: number): PeerAddress => ({ ip: `10.0.0.${n}`, port: 1 });

describe('PieceWorkQueue', () => {
  const nothingHeld = () => false;

  it('hands out only pieces the peer has, each once', () => {
    const queue = new PieceWorkQueue(tasks(4), inOrder);
    expect(queue.take(only(2, 3))?.index).toBe(2);
    expect(queue.take(ALL)?.index).toBe(0);
    expect(queue.take(NONE)).toBeUndefined();
    expect(queue.inFlightCount).toBe(2);
    expect(queue.pendingCount).toBe(2);
  });

  it('keeps a bitfield of the pieces done, and knows which are in progress', () => {
    const queue = new PieceWorkQueue(tasks(10), { ...inOrder, completed: [0, 9] });
    const a = queue.take(ALL) as PieceTask;
    const b = queue.take(ALL) as PieceTask;
    queue.requeue(b, { data: Buffer.alloc(100), sources: [{ ip: '10.0.0.1', port: 1 }] }); // partly downloaded, set aside
    expect([a.index, b.index]).toEqual([1, 2]);
    expect(queue.inProgress().sort()).toEqual([1, 2]);
    expect(queue.have.buffer.toString('hex')).toBe('8040');
    queue.complete(a);
    expect(queue.inProgress()).toEqual([2]);
    expect(queue.have.buffer.toString('hex')).toBe('c040');
  });

  it('tells listeners when a piece is requeued, and hands it out again', () => {
    const queue = new PieceWorkQueue(tasks(1), inOrder);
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
    const queue = new PieceWorkQueue(tasks(2), inOrder);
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
    const queue = new PieceWorkQueue(tasks(2), inOrder);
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
    const queue = new PieceWorkQueue(tasks(2), inOrder);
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
    const queue = new PieceWorkQueue(tasks(3), inOrder);
    const first = queue.take(ALL) as PieceTask;
    expect(queue.wantsFrom(only(0))).toBe(true); // in flight
    expect(queue.wantsFrom(only(2))).toBe(true); // queued
    queue.complete(first);
    expect(queue.wantsFrom(only(0))).toBe(false);
  });

  describe('choosing a piece', () => {
    const drain = (queue: PieceWorkQueue, n: number, has = ALL) => Array.from({ length: n }, () => queue.take(has)?.index);

    it('picks the first few at random, then the rarest first', () => {
      const queue = new PieceWorkQueue(tasks(8), inOrder);
      // Pieces 6 and 7 have one peer, 4 and 5 two, the rest three.
      [3, 3, 3, 3, 2, 2, 1, 1].forEach((count, i) => {
        for (let n = 0; n < count; n += 1) queue.countPeer(i, 1);
      });
      expect(drain(queue, RANDOM_FIRST_PIECES)).toEqual([0, 1, 2, 3]); // "random" is in order here
      queue.countPeer(4, -1);
      queue.countPeer(4, -1); // the last peers that had 4 left...
      queue.countPeer(4, 1); // ...and one came back, so it's as rare as 6 and 7
      expect(drain(queue, 4)).toEqual([4, 6, 7, 5]);
    });

    it('breaks ties differently each time', () => {
      const orders = Array.from({ length: 5 }, () => drain(new PieceWorkQueue(tasks(50)), 50).join());
      expect(new Set(orders).size).toBe(5);
      expect(orders[0]?.split(',').map(Number).sort((a, b) => a - b)).toEqual(tasks(50).map((t) => t.index));
    });

    it('skips pieces that were complete from the start', () => {
      const queue = new PieceWorkQueue(tasks(4), { ...inOrder, completed: [0, 2] });
      expect(queue.completedCount).toBe(2);
      expect(drain(queue, 3)).toEqual([1, 3, undefined]);
      expect(new PieceWorkQueue(tasks(1), { completed: [0] }).isComplete).toBe(true);
    });
  });

  describe('partly downloaded pieces', () => {
    const LENGTH = BLOCK_SIZE * 3;
    /** Blocks filled with `fill`, from `source`, at the given positions. */
    const blocks = (fill: number, source: PeerAddress, at: number[], length = LENGTH): PieceBlocks => {
      const data = Buffer.alloc(length);
      at.forEach((i) => data.fill(fill, i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE));
      return { data, sources: Array.from({ length: Math.ceil(length / BLOCK_SIZE) }, (_, i) => (at.includes(i) ? source : undefined)) };
    };

    it('come first, with their blocks', () => {
      const queue = new PieceWorkQueue(tasks(6, LENGTH), inOrder);
      const [, second] = [queue.take(ALL), queue.take(ALL)] as PieceTask[];
      const received = blocks(1, peer(1), [0, 2]);
      queue.requeue(second as PieceTask, received);
      expect(queue.take(only(3))?.index).toBe(3); // a peer without it gets something else
      expect(queue.take(ALL)?.index).toBe(1);
      expect(queue.takeBlocks(1, peer(2))).toBe(received);
      expect(queue.takeBlocks(1, peer(2))).toBeUndefined(); // handed over once
      expect(queue.takeBlocks(0, peer(2))).toBeUndefined();
    });

    it('combine the copies of several end-game workers', () => {
      const queue = new PieceWorkQueue(tasks(1, LENGTH));
      const task = queue.take(ALL) as PieceTask;
      queue.takeDuplicate(ALL, nothingHeld);
      queue.requeue(task, blocks(1, peer(1), [0]));
      queue.requeue(task, blocks(2, peer(2), [0, 1]));
      queue.take(ALL);
      const merged = queue.takeBlocks(0, peer(3)) as PieceBlocks;
      expect(merged.sources).toEqual([peer(1), peer(2), undefined]);
      expect([0, 1, 2].map((i) => merged.data[i * BLOCK_SIZE])).toEqual([1, 2, 0]);
    });

    it('are limited in memory, forgetting the oldest', () => {
      const big = MAX_PARTIAL_BYTES / 2;
      const queue = new PieceWorkQueue(tasks(3, big), inOrder);
      const taken = [queue.take(ALL), queue.take(ALL), queue.take(ALL)] as PieceTask[];
      taken.forEach((task) => queue.requeue(task, blocks(1, peer(1), [0], big)));
      taken.forEach(() => queue.take(ALL));
      expect([0, 1, 2].map((i) => queue.takeBlocks(i, peer(1)) !== undefined)).toEqual([false, true, true]);
    });

    it('once suspect, must come from one peer, and the good copy shows who sent bad blocks', () => {
      const queue = new PieceWorkQueue(tasks(1, LENGTH));
      const task = queue.take(ALL) as PieceTask;
      const failed = blocks(1, peer(1), [0, 1]);
      failed.sources[2] = peer(2); // zeros, which is right
      failed.data.fill(9, BLOCK_SIZE, BLOCK_SIZE + 1); // one bad byte from peer 1
      queue.markSuspect(0, failed);
      queue.requeue(task);

      queue.take(ALL);
      queue.requeue(task, blocks(1, peer(3), [0]));
      queue.take(ALL);
      expect(queue.takeBlocks(0, peer(4))).toBeUndefined(); // peer 3's
      queue.requeue(task, blocks(1, peer(4), [0, 1]));
      queue.take(ALL);
      expect(queue.takeBlocks(0, peer(4))?.sources).toEqual([peer(4), peer(4), undefined]); // the larger one is kept
      expect(queue.claimVerified(task)).toBe(true);
      expect(queue.findCulprits(0, blocks(1, peer(4), [0, 1]).data)).toEqual([peer(1)]);
      expect(queue.findCulprits(0, Buffer.alloc(LENGTH))).toEqual([]);
    });
  });

  describe('end-game duplicates', () => {
    it('gives none while anything is queued, or when turned off', () => {
      const queue = new PieceWorkQueue(tasks(2), inOrder);
      queue.take(ALL);
      expect(queue.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
      const off = new PieceWorkQueue(tasks(1), { endGame: false });
      off.take(ALL);
      expect(off.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
    });

    it('spreads duplicates over the pieces with fewest holders, up to 3 each', () => {
      const queue = new PieceWorkQueue(tasks(2), inOrder);
      queue.take(ALL);
      queue.take(ALL);
      const given = Array.from({ length: 5 }, () => queue.takeDuplicate(ALL, nothingHeld)?.index);
      expect(given).toEqual([0, 1, 0, 1, undefined]);
    });

    it('skips pieces the caller holds, the peer lacks, or that are already verified', () => {
      const queue = new PieceWorkQueue(tasks(3), inOrder);
      const [a] = [queue.take(ALL), queue.take(ALL), queue.take(ALL)] as PieceTask[];
      expect(queue.claimVerified(a as PieceTask)).toBe(true);
      expect(queue.takeDuplicate(ALL, (i) => i === 1)?.index).toBe(2);
      expect(queue.takeDuplicate(only(0), nothingHeld)).toBeUndefined();
    });

    it('limits the total bytes duplicated, but always allows one piece', () => {
      const queue = new PieceWorkQueue(tasks(2, MAX_DUPLICATE_BYTES + 1), inOrder);
      queue.take(ALL);
      queue.take(ALL);
      expect(queue.takeDuplicate(ALL, nothingHeld)?.index).toBe(0);
      expect(queue.takeDuplicate(ALL, nothingHeld)).toBeUndefined();
    });

    it('requeues a piece only when its last holder gives it up, and lets one copy win', () => {
      const queue = new PieceWorkQueue(tasks(1), inOrder);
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
