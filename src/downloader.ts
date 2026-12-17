import { FramedMessage, MessageId, parsePiece } from './message';
import { PeerConnection } from './peer';
import {
  BLOCK_SIZE,
  blockCount,
  blockLengthAt,
  buildPieceTasks,
  PieceAvailability,
  PieceTask,
  PieceWorkQueue,
  verifyPiece,
} from './piece-queue';
import { PeerOutcome, PeerPool, PeerPoolOptions } from './peer-pool';
import { PieceWriter } from './piece-writer';
import { TorrentMetadata } from './torrent';
import { formatPeer, PeerAddress } from './tracker';

/** Maximum `Request` messages in flight per peer (pipelining depth). */
export const MAX_BACKLOG = 5;
/** Give up on a peer if no requested block arrives for this long. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Give up on a peer that keeps us choked for this long. */
export const DEFAULT_UNCHOKE_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONNECTIONS = 30;
/** Disconnect a peer after this many pieces from it fail SHA-1 verification. */
export const MAX_HASH_FAILURES_PER_PEER = 3;
/** Fail the download after this long with no connected peer. */
export const DEFAULT_PEER_TIMEOUT_MS = 5 * 60_000;
/** Ask for more peers (`onPeersLow`) when fewer than this many are connected. */
export const DEFAULT_LOW_PEER_THRESHOLD = 5;

export type DownloadTorrent = Pick<
  TorrentMetadata,
  'infoHash' | 'length' | 'pieceLength' | 'pieceHashes'
> &
  Partial<Pick<TorrentMetadata, 'files' | 'isMultiFile'>>;

export interface DownloadProgress {
  completedPieces: number;
  totalPieces: number;
  downloadedBytes: number;
  totalBytes: number;
  activePeers: number;
}

export interface DownloadOptions {
  /** The output file, or the root directory for a multi-file torrent. */
  outputPath: string;
  peerId: Buffer;
  signal?: AbortSignal;
  /** Maximum simultaneous peer connections. Default 30. */
  maxConnections?: number;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  unchokeTimeoutMs?: number;
  /** Write to `<outputPath>.part` and rename on completion. Default `true`. */
  usePartFile?: boolean;
  onProgress?: (progress: DownloadProgress) => void;
  /** Receives warnings such as peer failures and hash mismatches. */
  log?: (message: string) => void;
  /**
   * Where peers come from. Pass one to add peers during the download (for
   * example from tracker re-announces); `peers` are added to it too. Default:
   * a new pool built from `reconnect`.
   */
  pool?: PeerPool;
  /** Reconnect backoff for the default pool. */
  reconnect?: Omit<PeerPoolOptions, 'now'>;
  /** Fail after this long with no connected peer. Default 5 minutes. */
  peerTimeoutMs?: number;
  /**
   * Called when fewer than `lowPeerThreshold` peers are connected, so the
   * caller can find more (it should rate-limit itself). Without it, the
   * download fails as soon as no peer is connected and none is left to retry.
   */
  onPeersLow?: () => void;
  lowPeerThreshold?: number;
}

export interface DownloadResult {
  outputPath: string;
  totalBytes: number;
  totalPieces: number;
}

/** The peer choked us; the piece should be requeued and the peer kept. */
export class PeerChokedError extends Error {
  constructor() {
    super('Peer choked us');
    this.name = 'PeerChokedError';
  }
}

/** The download finished or was aborted while this worker was busy. */
class QueueFinishedError extends Error {}

/** The peer sent too many corrupt pieces; it should not be retried. */
export class CorruptPeerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptPeerError';
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Keeps at most one `readMessage()` outstanding, so racing it against other
 * events (queue, timeouts) never loses a message: a read that loses a race
 * stays pending and is returned by the next `peek()`.
 */
class MessagePump {
  private pending: Promise<FramedMessage> | undefined;

  constructor(private readonly conn: PeerConnection) {}

  peek(): Promise<FramedMessage> {
    if (!this.pending) {
      const read = this.conn.readMessage();
      // A connection can close while nobody awaits the read; mark it handled.
      read.catch(() => undefined);
      this.pending = read;
    }
    return this.pending;
  }

  consume(): void {
    this.pending = undefined;
  }
}

type Raced<T> = { kind: 'value'; value: T } | { kind: 'finished' } | { kind: 'timeout' };

/**
 * Races `promise` against the queue finishing and an optional timeout.
 *
 * Uses the queue's abort signal with a listener removed after every race,
 * rather than `Promise.race` against a long-lived promise, which would keep one
 * reaction per call alive until the download ends (one per block received).
 */
function raceWork<T>(promise: Promise<T>, queue: PieceWorkQueue, timeoutMs?: number): Promise<Raced<T>> {
  return new Promise((resolve, reject) => {
    const finished = queue.finishedSignal;
    let timer: NodeJS.Timeout | undefined;
    const settle = (): void => {
      clearTimeout(timer);
      finished.removeEventListener('abort', onFinished);
    };
    const onFinished = (): void => {
      settle();
      resolve({ kind: 'finished' });
    };
    if (finished.aborted) {
      resolve({ kind: 'finished' });
      return;
    }
    finished.addEventListener('abort', onFinished, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        settle();
        resolve({ kind: 'timeout' });
      }, Math.max(0, timeoutMs));
    }
    promise.then(
      (value) => {
        settle();
        resolve({ kind: 'value', value });
      },
      (err: unknown) => {
        settle();
        reject(err);
      },
    );
  });
}

export interface PeerWorkerContext {
  queue: PieceWorkQueue;
  infoHash: Buffer;
  peerId: Buffer;
  numPieces: number;
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  unchokeTimeoutMs?: number;
  /** Hands off a verified piece; resolves once it is safely stored. */
  onPiece: (task: PieceTask, data: Buffer) => Promise<void>;
  onConnected?: () => void;
  onDisconnected?: () => void;
  log?: (message: string) => void;
}

/**
 * Downloads pieces from one peer until the queue finishes, then returns.
 * Rejects if the peer fails (connection error, timeout, too many corrupt
 * pieces); any piece in progress is requeued first.
 */
export async function runPeerWorker(peer: PeerAddress, ctx: PeerWorkerContext): Promise<void> {
  const label = formatPeer(peer);
  const conn = await PeerConnection.connect({
    host: peer.ip,
    port: peer.port,
    infoHash: ctx.infoHash,
    peerId: ctx.peerId,
    numPieces: ctx.numPieces,
    ...(ctx.connectTimeoutMs !== undefined && { connectTimeoutMs: ctx.connectTimeoutMs }),
    ...(ctx.handshakeTimeoutMs !== undefined && { handshakeTimeoutMs: ctx.handshakeTimeoutMs }),
    ...(ctx.signal !== undefined && { signal: ctx.signal }),
  });
  ctx.onConnected?.();

  const pump = new MessagePump(conn);
  const availability: PieceAvailability = { hasPiece: (i) => conn.bitfield.hasPiece(i) };
  let hashFailures = 0;

  try {
    await conn.sendUnchoke();
    await conn.sendInterested();

    while (!ctx.queue.isFinished) {
      if (conn.choked) {
        if (!(await waitForUnchoke(conn, pump, ctx, label))) {
          break;
        }
        continue;
      }

      const task = await acquireTask(conn, pump, availability, ctx);
      if (task === 'retry') {
        continue;
      }
      if (task === undefined) {
        break;
      }

      let data: Buffer;
      try {
        data = await downloadPiece(conn, pump, task, ctx, label);
      } catch (err) {
        ctx.queue.requeue(task);
        if (err instanceof PeerChokedError) {
          continue;
        }
        if (err instanceof QueueFinishedError) {
          break;
        }
        throw err;
      }

      if (!verifyPiece(data, task)) {
        ctx.queue.requeue(task);
        hashFailures += 1;
        ctx.log?.(`Piece ${task.index} from ${label} failed SHA-1 verification (${hashFailures}/${MAX_HASH_FAILURES_PER_PEER})`);
        if (hashFailures >= MAX_HASH_FAILURES_PER_PEER) {
          throw new CorruptPeerError(`Peer ${label} sent ${hashFailures} corrupt pieces`);
        }
        continue;
      }

      try {
        await ctx.onPiece(task, data);
      } catch (err) {
        ctx.queue.requeue(task);
        throw err;
      }
    }
  } finally {
    await conn.close();
    ctx.onDisconnected?.();
  }
}

function handleBackgroundMessage(msg: FramedMessage, queue: PieceWorkQueue): void {
  // Choke/Unchoke/Have/Bitfield are already applied to the connection's state;
  // availability changes may let a parked queue waiter proceed.
  if (msg && (msg.id === MessageId.Have || msg.id === MessageId.Bitfield)) {
    queue.notifyAvailabilityChanged();
  }
}

/** Waits until unchoked. Returns `false` if the queue finished first. */
async function waitForUnchoke(
  conn: PeerConnection,
  pump: MessagePump,
  ctx: PeerWorkerContext,
  label: string,
): Promise<boolean> {
  const timeoutMs = ctx.unchokeTimeoutMs ?? DEFAULT_UNCHOKE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (conn.choked) {
    const result = await raceWork(pump.peek(), ctx.queue, deadline - Date.now());
    if (result.kind === 'finished') {
      return false;
    }
    if (result.kind === 'timeout') {
      throw new Error(`Peer ${label} did not unchoke us within ${timeoutMs}ms`);
    }
    pump.consume();
    handleBackgroundMessage(result.value, ctx.queue);
  }
  return true;
}

/**
 * Waits for a piece this peer has while still processing its messages (a
 * `Have` can make a piece available; a `Choke` means we should stop asking).
 * Returns `undefined` when the queue finishes, or `'retry'` if we got choked.
 */
async function acquireTask(
  conn: PeerConnection,
  pump: MessagePump,
  availability: PieceAvailability,
  ctx: PeerWorkerContext,
): Promise<PieceTask | 'retry' | undefined> {
  for (;;) {
    const cancel = new AbortController();
    const taskPromise = ctx.queue.next(availability, cancel.signal);
    let result: { kind: 'task'; task: PieceTask | undefined } | { kind: 'message'; msg: FramedMessage };
    try {
      result = await Promise.race([
        taskPromise.then((task) => ({ kind: 'task' as const, task })),
        pump.peek().then((msg) => ({ kind: 'message' as const, msg })),
      ]);
    } catch (err) {
      // The connection died while we waited. Withdraw from the queue so it
      // never hands a piece to this dead worker, and return any piece it
      // assigned in the meantime.
      cancel.abort();
      const orphan = await taskPromise;
      if (orphan) {
        ctx.queue.requeue(orphan);
      }
      throw err;
    }
    if (result.kind === 'task') {
      return result.task;
    }

    // A message arrived first. Cancel the wait; if a task was assigned in the
    // same tick, `taskPromise` still yields it, so it is never dropped.
    cancel.abort();
    const task = await taskPromise;
    pump.consume();
    handleBackgroundMessage(result.msg, ctx.queue);

    if (conn.choked) {
      if (task) {
        ctx.queue.requeue(task);
      }
      return 'retry';
    }
    if (task) {
      return task;
    }
  }
}

/**
 * Downloads one piece in 16 KiB blocks, keeping up to `MAX_BACKLOG` requests
 * in flight. Throws `PeerChokedError` if choked mid-piece, and a timeout error
 * if no requested block arrives within the request timeout.
 */
async function downloadPiece(
  conn: PeerConnection,
  pump: MessagePump,
  task: PieceTask,
  ctx: PeerWorkerContext,
  label: string,
): Promise<Buffer> {
  const timeoutMs = ctx.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const data = Buffer.alloc(task.length);
  const totalBlocks = blockCount(task.length);
  const received = new Uint8Array(totalBlocks);
  let receivedCount = 0;
  let nextBlock = 0;
  let backlog = 0;
  let lastProgress = Date.now();

  while (receivedCount < totalBlocks) {
    if (conn.choked) {
      throw new PeerChokedError();
    }
    while (backlog < MAX_BACKLOG && nextBlock < totalBlocks) {
      const begin = nextBlock * BLOCK_SIZE;
      await conn.sendRequest(task.index, begin, blockLengthAt(task.length, begin));
      nextBlock += 1;
      backlog += 1;
    }

    // Keep-alives and unrelated messages don't reset the deadline; only blocks do.
    const result = await raceWork(pump.peek(), ctx.queue, lastProgress + timeoutMs - Date.now());
    if (result.kind === 'finished') {
      throw new QueueFinishedError();
    }
    if (result.kind === 'timeout') {
      throw new Error(`Peer ${label} timed out after ${timeoutMs}ms on piece ${task.index}`);
    }
    pump.consume();
    const msg = result.value;
    if (msg === null) {
      continue;
    }
    if (msg.id === MessageId.Choke) {
      throw new PeerChokedError();
    }
    if (msg.id !== MessageId.Piece) {
      handleBackgroundMessage(msg, ctx.queue);
      continue;
    }

    const { index, begin, block } = parsePiece(msg);
    const blockIdx = begin / BLOCK_SIZE;
    // Ignore stale blocks (other pieces, e.g. requested before a choke),
    // unrequested offsets, and duplicates.
    if (
      index !== task.index ||
      !Number.isInteger(blockIdx) ||
      blockIdx >= nextBlock ||
      received[blockIdx] === 1
    ) {
      continue;
    }
    const expected = blockLengthAt(task.length, begin);
    if (block.length !== expected) {
      throw new Error(
        `Peer ${label} sent ${block.length} bytes for block at ${begin} of piece ${index}, expected ${expected}`,
      );
    }
    block.copy(data, begin);
    received[blockIdx] = 1;
    receivedCount += 1;
    backlog -= 1;
    lastProgress = Date.now();
  }
  return data;
}

/**
 * Downloads a torrent from `peers` into `options.outputPath` (a file, or a
 * directory for a multi-file torrent).
 *
 * Up to `maxConnections` peer workers run at once; when one exits, the next
 * unused peer is tried. Verified pieces are written by a single serialized
 * writer (the Go plan's `results` channel + main loop). Rejects if every peer
 * fails with pieces remaining, on a disk error, or when aborted; the partial
 * output is deleted in those cases.
 */
export async function downloadTorrent(
  torrent: DownloadTorrent,
  peers: PeerAddress[],
  options: DownloadOptions,
): Promise<DownloadResult> {
  const tasks = buildPieceTasks(torrent);
  if (options.signal?.aborted) {
    throw new Error('Download aborted');
  }

  const queue = new PieceWorkQueue(tasks);
  const writer = await PieceWriter.open(options.outputPath, {
    totalLength: torrent.length,
    pieceLength: torrent.pieceLength,
    ...(torrent.isMultiFile && torrent.files !== undefined && { files: torrent.files }),
    ...(options.usePartFile !== undefined && { usePartFile: options.usePartFile }),
  });

  const internal = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, internal.signal])
    : internal.signal;
  const onAbort = (): void => queue.abort();
  signal.addEventListener('abort', onAbort, { once: true });

  let fatalError: Error | undefined;
  let downloadedBytes = 0;
  let activePeers = 0;
  const report = (): void =>
    options.onProgress?.({
      completedPieces: queue.completedCount,
      totalPieces: queue.total,
      downloadedBytes,
      totalBytes: torrent.length,
      activePeers,
    });

  // Single serialized writer: each verified piece is written, then counted.
  let writeChain: Promise<void> = Promise.resolve();
  const onPiece = (task: PieceTask, data: Buffer): Promise<void> => {
    const write = writeChain.then(async () => {
      if (queue.isFinished) {
        return; // aborted while queued
      }
      await writer.writePiece(task.index, data);
      queue.complete(task);
      downloadedBytes += data.length;
      report();
    });
    writeChain = write.catch(() => undefined);
    return write.catch((err: unknown) => {
      if (!fatalError) {
        fatalError = new Error(`Failed to write piece ${task.index}: ${errorMessage(err)}`);
        internal.abort();
      }
      throw fatalError;
    });
  };

  const ctx: PeerWorkerContext = {
    queue,
    infoHash: torrent.infoHash,
    peerId: options.peerId,
    numPieces: tasks.length,
    signal,
    onPiece,
    ...(options.connectTimeoutMs !== undefined && { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.handshakeTimeoutMs !== undefined && { handshakeTimeoutMs: options.handshakeTimeoutMs }),
    ...(options.requestTimeoutMs !== undefined && { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.unchokeTimeoutMs !== undefined && { unchokeTimeoutMs: options.unchokeTimeoutMs }),
    ...(options.log !== undefined && { log: options.log }),
  };

  const pool = options.pool ?? new PeerPool(options.reconnect);
  pool.add(peers);
  const peerTimeoutMs = options.peerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
  let noPeersFor: string | undefined;
  let peerTimer: NodeJS.Timeout | undefined;
  const armPeerTimer = (): void => {
    clearTimeout(peerTimer);
    peerTimer = setTimeout(() => {
      noPeersFor = `no peer connected for ${formatMs(peerTimeoutMs)}`;
      internal.abort();
    }, peerTimeoutMs);
  };
  ctx.onConnected = () => {
    activePeers += 1;
    clearTimeout(peerTimer);
    report();
  };
  ctx.onDisconnected = () => {
    activePeers -= 1;
    if (activePeers === 0 && !queue.isFinished) {
      armPeerTimer();
    }
    report();
  };
  armPeerTimer();
  report(); // an initial state, so a display has something to show before any peer connects

  const peerErrors: string[] = [];
  try {
    await runPeerPool({
      pool,
      queue,
      limit: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
      lowPeerThreshold: options.lowPeerThreshold ?? DEFAULT_LOW_PEER_THRESHOLD,
      connectedCount: () => activePeers,
      ...(options.onPeersLow !== undefined && { onPeersLow: options.onPeersLow }),
      onExhausted: () => {
        noPeersFor = peerErrors.length === 0 && pool.size === 0 ? 'no peers' : undefined;
        internal.abort();
      },
      worker: async (peer): Promise<PeerOutcome> => {
        let delivered = 0;
        const peerCtx: PeerWorkerContext = {
          ...ctx,
          onPiece: async (task, data) => {
            await ctx.onPiece(task, data);
            delivered += 1;
          },
        };
        try {
          await runPeerWorker(peer, peerCtx);
          return delivered > 0 ? 'productive' : 'failed';
        } catch (err) {
          const message = `${formatPeer(peer)}: ${errorMessage(err)}`;
          peerErrors.push(message);
          options.log?.(`Peer failed: ${message}`);
          if (err instanceof CorruptPeerError) {
            return 'banned';
          }
          return delivered > 0 ? 'productive' : 'failed';
        }
      },
    });
    await writeChain;

    if (fatalError) {
      throw fatalError;
    }
    if (options.signal?.aborted) {
      throw new Error('Download aborted');
    }
    if (!queue.isComplete) {
      const remaining = queue.total - queue.completedCount;
      const details = peerErrors.slice(-3).map((e) => `\n  ${e}`).join('');
      throw new Error(
        `All peers disconnected with ${remaining} of ${queue.total} pieces remaining` +
          (noPeersFor !== undefined ? ` (${noPeersFor})` : '') +
          details,
      );
    }

    await writer.finish();
    return { outputPath: options.outputPath, totalBytes: torrent.length, totalPieces: queue.total };
  } finally {
    clearTimeout(peerTimer);
    signal.removeEventListener('abort', onAbort);
    queue.abort(); // release any waiters if we exit early
    await writer.abort(); // no-op after a successful finish()
  }
}

function formatMs(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : `${ms / 1000} s`;
}

interface PeerPoolRun {
  pool: PeerPool;
  queue: PieceWorkQueue;
  limit: number;
  lowPeerThreshold: number;
  connectedCount: () => number;
  onPeersLow?: () => void;
  /** No worker is running, no peer is left to retry, and no new peers can arrive. */
  onExhausted: () => void;
  /** Runs one peer and reports how it ended. Must not reject. */
  worker: (peer: PeerAddress) => Promise<PeerOutcome>;
}

/**
 * Keeps up to `limit` peer workers running, taking ready peers from the pool
 * as slots free up, when backoffs expire, and when new peers are added.
 * Resolves once the queue has finished and every worker has exited.
 */
function runPeerPool(run: PeerPoolRun): Promise<void> {
  const { pool, queue, limit } = run;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`Invalid maxConnections: ${limit}`);
  }
  return new Promise((resolve) => {
    let running = 0;
    let retryTimer: NodeJS.Timeout | undefined;
    let done = false;
    let lowSignalled = false;

    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(retryTimer);
      unsubscribe();
      queue.finishedSignal.removeEventListener('abort', launch);
      resolve();
    };

    function launch(): void {
      if (done) {
        return;
      }
      if (queue.isFinished) {
        if (running === 0) {
          finish();
        }
        return;
      }
      while (running < limit) {
        const peer = pool.take();
        if (!peer) {
          break;
        }
        running += 1;
        void run.worker(peer).then((outcome) => {
          pool.release(peer, outcome);
          running -= 1;
          launch();
        });
      }

      clearTimeout(retryTimer);
      const next = pool.nextRetryAt();
      if (running < limit && next !== undefined) {
        retryTimer = setTimeout(launch, Math.max(0, next - Date.now()));
      }

      // Ask for more peers once each time the count falls below the threshold
      // (and again whenever it has recovered and fallen again).
      const low = run.connectedCount() < run.lowPeerThreshold && running < limit;
      if (low && !lowSignalled) {
        run.onPeersLow?.();
      }
      lowSignalled = low;

      if (running === 0 && !pool.hasRetryable() && !run.onPeersLow) {
        run.onExhausted();
      }
    }

    const unsubscribe = pool.onChange(launch);
    queue.finishedSignal.addEventListener('abort', launch, { once: true });
    launch();
  });
}
