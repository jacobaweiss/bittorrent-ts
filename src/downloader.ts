import { Log } from './log';
import { PeerConnection, SelfConnectionError } from './peer';
import { CorruptPeerError, IdlePeerError, MAX_HASH_FAILURES_PER_PEER, PeerSession, PeerSessionContext, SessionLifetime, WasteCounter } from './peer-session';
import { buildPieceTasks, PieceTask, PieceWorkQueue, verifyPiece } from './piece-queue';
import { PeerOutcome, PeerPool, PeerPoolOptions, PeerSource } from './peer-pool';
import { FileLayout, FileProgress } from './file-layout';
import { layoutFiles, MissingOutputError, outputFiles, RecordedFile, statFiles, unchangedSince } from './output-files';
import type { LiveDetail } from './summary';
import { PieceWriter } from './piece-writer';
import { TorrentMetadata } from './torrent';
import { formatPeer, PeerAddress } from './tracker';
import { RateLimiter, Uploader, UploaderOptions } from './uploader';
import { errorMessage } from './errors';

export const DEFAULT_MAX_CONNECTIONS = 30;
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

export interface OpenOutputOptions {
  /** The output file, or the root directory for a multi-file torrent. */
  outputPath: string;
  /** Write to `<outputPath>.part` and rename on completion. Default `true`. */
  usePartFile?: boolean;
  /** Keep the `.part` if the download doesn't finish, so it can be resumed. Default `false`. */
  keepPartial?: boolean;
  signal?: AbortSignal;
  /** Called while the pieces of an earlier run are being checked, and once when that's done. */
  onCheck?: (progress: CheckProgress) => void;
  /** Read at most this many bytes per second while checking, or share a limiter with other torrents. Default: no limit. */
  checkRate?: number | RateLimiter;
  /**
   * `outputPath` holds this torrent's finished download from an earlier run
   * (Story 44): open the files where they are instead of a `.part`.
   */
  inPlace?: InPlaceOptions;
}

export interface InPlaceOptions {
  /** The files as they were at completion. If they all still match, the pieces aren't hashed again. */
  recorded?: readonly RecordedFile[];
  /** Hash every piece, even if nothing seems to have changed. */
  recheck?: boolean;
}

export interface CheckProgress {
  checkedPieces: number;
  totalPieces: number;
  /** Of those checked, how many are good. */
  validPieces: number;
}

/** Where a download is written, and what it already holds. */
export interface DownloadOutput {
  writer: PieceWriter;
  /** Indices of the pieces that are already there, verified. */
  completed: ReadonlySet<number>;
  completedBytes: number;
  /** In place: the files with a missing or damaged piece, `/`-separated below the root. */
  damagedFiles?: string[];
  /** In place: the files were unchanged since completion, so nothing was hashed. */
  trusted?: boolean;
}

/**
 * Opens the output files. If an earlier run of the same torrent left a
 * `.part`, checks every piece in it against its hash. Whoever calls this must
 * see to it that the writer ends in `finish()` or `abort()`.
 */
export async function openOutput(torrent: DownloadTorrent, options: OpenOutputOptions): Promise<DownloadOutput> {
  const tasks = buildPieceTasks(torrent);
  const { signal } = options;
  if (signal?.aborted) {
    throw new Error('Download aborted');
  }
  if (options.inPlace) {
    return openInPlace(torrent, tasks, options, options.inPlace);
  }
  const writer = await PieceWriter.open(options.outputPath, {
    infoHash: torrent.infoHash,
    totalLength: torrent.length,
    pieceLength: torrent.pieceLength,
    ...(torrent.isMultiFile && torrent.files !== undefined && { files: torrent.files }),
    ...(options.usePartFile !== undefined && { usePartFile: options.usePartFile }),
    ...(options.keepPartial !== undefined && { keepPartial: options.keepPartial }),
  });
  if (!writer.resumed) {
    return { writer, completed: new Set(), completedBytes: 0 };
  }
  return { writer, ...(await checkPieces(writer, tasks, options)) };
}

/** Hashes every piece on disk, reporting progress. Closes the writer if it fails or is aborted. */
async function checkPieces(
  writer: PieceWriter,
  tasks: readonly PieceTask[],
  { signal, onCheck, checkRate }: OpenOutputOptions,
): Promise<{ completed: Set<number>; completedBytes: number }> {
  const completed = new Set<number>();
  let completedBytes = 0;
  const limiter = typeof checkRate === 'number' ? new RateLimiter(checkRate) : checkRate;
  const waitSignal = signal ?? new AbortController().signal;
  try {
    for (const task of tasks) {
      if (signal?.aborted) {
        throw new Error('Download aborted');
      }
      onCheck?.({ checkedPieces: task.index, totalPieces: tasks.length, validPieces: completed.size });
      await limiter?.wait(task.length, waitSignal);
      const data = await writer.readPiece(task.index, 0, task.length);
      if (data && verifyPiece(data, task)) {
        completed.add(task.index);
        completedBytes += task.length;
      }
    }
    onCheck?.({ checkedPieces: tasks.length, totalPieces: tasks.length, validPieces: completed.size });
  } catch (err) {
    await writer.abort();
    throw signal?.aborted ? new Error('Download aborted') : err;
  }
  return { completed, completedBytes };
}

/**
 * Opens a finished download where it is. Its pieces are trusted without
 * hashing if every file has the size and modification time recorded at
 * completion; otherwise they're hashed. Throws `MissingOutputError`, having
 * created nothing, if none of the files is there any more.
 */
async function openInPlace(torrent: DownloadTorrent, tasks: readonly PieceTask[], options: OpenOutputOptions, inPlace: InPlaceOptions): Promise<DownloadOutput> {
  const multiFile = torrent.isMultiFile === true && torrent.files !== undefined;
  const files = outputFiles(options.outputPath, torrent);
  const now = await statFiles(files);
  if (files.every((file, i) => now[i] === undefined || file.length === 0) && torrent.length > 0) {
    throw new MissingOutputError(options.outputPath);
  }
  const writer = await PieceWriter.open(options.outputPath, {
    infoHash: torrent.infoHash,
    totalLength: torrent.length,
    pieceLength: torrent.pieceLength,
    inPlace: true,
    ...(multiFile && { files: torrent.files }),
  });
  if (!inPlace.recheck && unchangedSince(inPlace.recorded, now, files)) {
    return { writer, completed: new Set(tasks.map((t) => t.index)), completedBytes: torrent.length, damagedFiles: [], trusted: true };
  }
  const { completed, completedBytes } = await checkPieces(writer, tasks, options);
  const layout = new FileLayout(layoutFiles(torrent));
  const damaged = new Set<number>();
  for (const task of tasks) {
    if (completed.has(task.index)) continue;
    for (const segment of layout.segments(task.index * torrent.pieceLength, task.length)) damaged.add(segment.fileIndex);
  }
  const damagedFiles = files.filter((file) => damaged.has(file.index)).map((file) => file.path);
  return { writer, completed, completedBytes, damagedFiles };
}

export interface DownloadOptions extends Omit<OpenOutputOptions, 'outputPath'> {
  /** The output file, or the root directory for a multi-file torrent. */
  outputPath: string;
  /** The output, if it's already open. Otherwise it's opened with the options here. */
  output?: DownloadOutput;
  peerId: Buffer;
  /** Maximum simultaneous peer connections. Default 30. */
  maxConnections?: number;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  unchokeTimeoutMs?: number;
  /** Disconnect a peer that has had nothing we need for this long. Default 60 s. */
  idleTimeoutMs?: number;
  keepAliveMs?: number;
  /** Disconnect a peer that has sent nothing at all for this long. Default 3 minutes. */
  silenceTimeoutMs?: number;
  /** Most requests in flight per peer. Default 64. */
  pipelineDepth?: number;
  /** Request the last pieces from several peers at once. Default `true`. */
  endGame?: boolean;
  /** Learn about more peers from connected ones (BEP 11). Default `true`. */
  pex?: boolean;
  /** Peers that connect to us. */
  incoming?: IncomingPeers;
  /** Share pieces with other peers. `limit` is in bytes per second. Default: on, with no limit. */
  upload?: false | Pick<UploaderOptions, 'limit' | 'slots' | 'rechokeMs'>;
  /** Called with the size of every block uploaded. */
  onUpload?: (bytes: number) => void;
  /**
   * Once everything is downloaded, keep uploading until `signal` aborts; that
   * is then a success. Default `false`.
   */
  seed?: boolean;
  /** The download is complete and in place. With `seed`, seeding starts now. */
  onComplete?: (result: DownloadResult) => void;
  onProgress?: (progress: DownloadProgress) => void;
  /** Receives details such as peer failures and hash mismatches. */
  log?: Log;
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
   * caller can find more (it should rate-limit itself). Without it (or
   * `incoming`), the download fails as soon as no peer is connected and none is left to retry.
   */
  onPeersLow?: () => void;
  lowPeerThreshold?: number;
  /**
   * Called once at the start with a function that describes the download's
   * pieces, files and peers when called. Nothing is worked out until it is.
   */
  inspect?: (snapshot: () => DownloadSnapshot) => void;
}

/** What `inspect` describes. */
export type DownloadSnapshot = Required<Pick<LiveDetail, 'pieces' | 'files' | 'peerList' | 'wastedBytes' | 'corruptPieces'>> &
  Pick<LiveDetail, 'pex'>;

/** Where incoming connections come from: a `PeerListener`. */
export interface IncomingPeers {
  /** The port to tell peers about. */
  readonly publicPort: number;
  setHandler(handler: (conn: PeerConnection) => void): void;
}

export interface DownloadResult {
  outputPath: string;
  totalBytes: number;
  totalPieces: number;
  /** How much of `totalBytes` an earlier run had already downloaded. */
  resumedBytes: number;
}

/** Every peer is gone with pieces still missing. */
export class PeersExhaustedError extends Error {
  readonly failure = 'nobody-found';
  constructor(message: string) {
    super(message);
    this.name = 'PeersExhaustedError';
  }
}

/**
 * Downloads a torrent from `peers` into `options.outputPath` (a file, or a
 * directory for a multi-file torrent), sharing finished pieces as it goes.
 *
 * Up to `maxConnections` peer workers run at once; when one exits, the next
 * unused peer is tried. Verified pieces are written by a single serialized
 * writer (the Go plan's `results` channel + main loop). Rejects if every peer
 * fails with pieces remaining, on a disk error, or when aborted; the partial
 * output is deleted in those cases unless `keepPartial` is set.
 */
export async function downloadTorrent(
  torrent: DownloadTorrent,
  peers: PeerAddress[],
  options: DownloadOptions,
): Promise<DownloadResult> {
  const tasks = buildPieceTasks(torrent);
  const { writer, completed, completedBytes } = options.output ?? (await openOutput(torrent, options));
  if (options.signal?.aborted) {
    await writer.abort();
    throw new Error('Download aborted');
  }
  const queue = new PieceWorkQueue(tasks, {
    completed,
    ...(options.endGame !== undefined && { endGame: options.endGame }),
  });

  const uploader =
    options.upload === false
      ? undefined
      : new Uploader({
          ...options.upload,
          totalLength: torrent.length,
          pieceLength: torrent.pieceLength,
          have: completed,
          read: (index, begin, length) => writer.readPiece(index, begin, length),
          isSeeding: () => queue.isComplete,
          ...(options.onUpload !== undefined && { onUpload: options.onUpload }),
          ...(options.log !== undefined && { log: options.log }),
        });

  const internal = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, internal.signal])
    : internal.signal;
  const onAbort = (): void => queue.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  /** When peers are no longer needed: at the end of the download, or of seeding. */
  const lifetime: SessionLifetime = !options.seed
    ? queue
    : {
        get isFinished() {
          return queue.isComplete ? signal.aborted : queue.isFinished;
        },
        onChange: (listener) => {
          const unsubscribe = queue.onChange(listener);
          signal.addEventListener('abort', listener);
          return () => {
            unsubscribe();
            signal.removeEventListener('abort', listener);
          };
        },
      };

  let fatalError: Error | undefined;
  let downloadedBytes = completedBytes;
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
      uploader?.addPiece(task.index);
      queue.complete(task);
      fileProgress?.addPiece(task.index);
      downloadedBytes += data.length;
      report();
    });
    writeChain = write.catch(() => undefined);
    return write.catch((err: unknown) => {
      if (!fatalError) {
        fatalError = new Error(`Failed to write piece ${task.index}: ${errorMessage(err)}`, { cause: err });
        internal.abort();
      }
      throw fatalError;
    });
  };

  const pool = options.pool ?? new PeerPool(options.reconnect);
  pool.add(peers, 'tracker');
  const waste: WasteCounter = { bytes: 0, corruptPieces: 0 };
  /** Addresses learned from peer exchange. */
  let pexPeers = 0;

  /** How many pieces each peer corrupted, also across reconnects. */
  const corruptions = new Map<string, number>();
  const connections = new Map<string, PeerConnection>();
  const onCorrupt = (source: PeerAddress): number => {
    const key = formatPeer(source);
    const count = (corruptions.get(key) ?? 0) + 1;
    corruptions.set(key, count);
    if (count >= MAX_HASH_FAILURES_PER_PEER) {
      pool.ban(source);
      void connections.get(key)?.close();
    }
    return count;
  };

  const ctx: PeerSessionContext = {
    queue,
    lifetime,
    ...(uploader !== undefined && { uploader }),
    onCorrupt,
    pieceLength: torrent.pieceLength,
    onPiece,
    waste,
    ...(options.pex !== false && {
      onPexPeers: (found: PeerAddress[]): void => {
        pexPeers += found.length;
        const added = pool.add(found, 'pex');
        options.log?.(`Peer exchange returned ${found.length} peer${found.length === 1 ? '' : 's'} (${added} new or retried)`, 'info');
      },
    }),
    ...(options.pipelineDepth !== undefined && { pipelineDepth: options.pipelineDepth }),
    ...(options.requestTimeoutMs !== undefined && { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.unchokeTimeoutMs !== undefined && { unchokeTimeoutMs: options.unchokeTimeoutMs }),
    ...(options.idleTimeoutMs !== undefined && { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.log !== undefined && { log: options.log }),
  };
  const connect = (peer: PeerAddress): Promise<PeerConnection> =>
    PeerConnection.connect({
      host: peer.ip,
      port: peer.port,
      infoHash: torrent.infoHash,
      peerId: options.peerId,
      numPieces: tasks.length,
      signal,
      ...(options.connectTimeoutMs !== undefined && { connectTimeoutMs: options.connectTimeoutMs }),
      ...(options.handshakeTimeoutMs !== undefined && { handshakeTimeoutMs: options.handshakeTimeoutMs }),
      ...(options.keepAliveMs !== undefined && { keepAliveMs: options.keepAliveMs }),
      ...(options.silenceTimeoutMs !== undefined && { silenceTimeoutMs: options.silenceTimeoutMs }),
    });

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
  /** Peer ids of connected peers: the same peer may reach us from a second address. */
  const connectedIds = new Set<string>();
  /** Connected peers, and where we heard of each. */
  const sessions = new Map<PeerSession, PeerSource>();
  /** Runs one connected peer, keeping the peer count and the no-peer timer up to date. */
  const runConnected = async (conn: PeerConnection, label: string, peerCtx: PeerSessionContext, source: PeerSource): Promise<void> => {
    const id = conn.remotePeerId.toString('hex');
    if (connectedIds.has(id)) {
      await conn.close();
      throw new Error('already connected to this peer');
    }
    connectedIds.add(id);
    connections.set(formatPeer(conn.address), conn);
    activePeers += 1;
    clearTimeout(peerTimer);
    report();
    let session: PeerSession | undefined;
    try {
      session = new PeerSession(conn, label, peerCtx);
      sessions.set(session, source);
      await session.run();
    } finally {
      if (session) sessions.delete(session);
      connectedIds.delete(id);
      connections.delete(formatPeer(conn.address));
      activePeers -= 1;
      if (activePeers === 0 && !queue.isFinished) {
        armPeerTimer();
      }
      report();
    }
  };
  /** Built on the first snapshot, then kept up to date as pieces are verified. */
  let fileProgress: FileProgress | undefined;
  const files = torrent.files ?? [];
  options.inspect?.(() => {
    const now = Date.now();
    const progress = (fileProgress ??= new FileProgress(new FileLayout(files), torrent.pieceLength, (index) => queue.have.hasPiece(index)));
    const fileDetails = files.flatMap((file, i) => {
      if (file.padding) return [];
      const doneBytes = progress.doneBytes(i);
      return [{ path: file.path.join('/'), size: file.length, doneBytes, percent: file.length > 0 ? (doneBytes / file.length) * 100 : 100 }];
    });
    return {
      pieces: {
        done: queue.completedCount,
        missing: queue.total - queue.completedCount,
        inProgress: queue.inProgress(),
        bitfield: queue.have.buffer.toString('hex'),
      },
      files: fileDetails,
      peerList: [...sessions].map(([session, source]) => ({ ...session.snapshot(now), source })),
      wastedBytes: waste.bytes,
      corruptPieces: waste.corruptPieces,
      ...(options.pex !== false && { pex: { peers: pexPeers } }),
    };
  });
  armPeerTimer();
  report(); // an initial state, so a display has something to show before any peer connects

  const result: DownloadResult = {
    outputPath: options.outputPath,
    totalBytes: torrent.length,
    totalPieces: queue.total,
    resumedBytes: completedBytes,
  };
  const peerErrors: string[] = [];
  try {
    const peersDone = runPeerPool({
      pool,
      queue: lifetime,
      limit: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
      lowPeerThreshold: options.lowPeerThreshold ?? DEFAULT_LOW_PEER_THRESHOLD,
      connectedCount: () => activePeers,
      ...(options.onPeersLow !== undefined && { onPeersLow: options.onPeersLow }),
      onExhausted: () => {
        noPeersFor = peerErrors.length === 0 && pool.size === 0 ? 'no peers' : undefined;
        internal.abort();
      },
      ...(options.incoming !== undefined && { incoming: options.incoming }),
      worker: async (peer, incoming): Promise<PeerOutcome> => {
        const label = incoming ? `${formatPeer(peer)} (incoming)` : formatPeer(peer);
        let delivered = 0;
        const peerCtx: PeerSessionContext = {
          ...ctx,
          ...(options.incoming !== undefined && { listenPort: options.incoming.publicPort }),
          onPiece: async (task, data) => {
            await onPiece(task, data);
            delivered += 1;
          },
        };
        try {
          const source = incoming ? 'incoming' : (pool.sourceOf(peer) ?? 'tracker');
          await runConnected(incoming ?? (await connect(peer)), label, peerCtx, source);
        } catch (err) {
          const message = `${label}: ${errorMessage(err)}`;
          peerErrors.push(message);
          options.log?.(`Peer failed: ${message}`, 'peer-failure');
          if (err instanceof CorruptPeerError || err instanceof SelfConnectionError) {
            return 'banned';
          }
          if (err instanceof IdlePeerError) {
            return 'failed'; // whatever it delivered, it has nothing left for us
          }
        }
        return delivered > 0 ? 'productive' : 'failed';
      },
    });
    if (options.seed) {
      // Move the files into place as soon as they're complete, while peers stay connected.
      await Promise.race([peersDone, finished(queue)]);
      if (queue.isComplete) {
        clearTimeout(peerTimer);
        try {
          await writer.finish();
          options.onComplete?.(result);
        } catch (err) {
          fatalError = err as Error;
          internal.abort();
        }
      }
    }
    await peersDone;
    await writeChain;

    if (fatalError) {
      throw fatalError;
    }
    if (options.seed && queue.isComplete) {
      return result;
    }
    if (options.signal?.aborted) {
      throw new Error('Download aborted');
    }
    if (!queue.isComplete) {
      const remaining = queue.total - queue.completedCount;
      const details = peerErrors.slice(-3).map((e) => `\n  ${e}`).join('');
      throw new PeersExhaustedError(
        `All peers disconnected with ${remaining} of ${queue.total} pieces remaining` +
          (noPeersFor !== undefined ? ` (${noPeersFor})` : '') +
          details,
      );
    }

    await writer.finish();
    options.onComplete?.(result);
    return result;
  } finally {
    clearTimeout(peerTimer);
    signal.removeEventListener('abort', onAbort);
    queue.abort(); // release any waiters if we exit early
    uploader?.close();
    await writer.abort(); // after a successful finish(), only closes files read for seeding
  }
}

function finished(queue: PieceWorkQueue): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (queue.isFinished) {
        unsubscribe();
        resolve();
      }
    };
    const unsubscribe = queue.onChange(check);
    check();
  });
}

export function formatMs(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : `${ms / 1000} s`;
}

export interface PeerPoolRun {
  pool: PeerPool;
  /** Says when to stop: a piece queue, or anything else that finishes. */
  queue: Pick<PieceWorkQueue, 'isFinished' | 'onChange'>;
  limit: number;
  lowPeerThreshold: number;
  connectedCount: () => number;
  onPeersLow?: () => void;
  /** No worker is running, no peer is left to retry, and no new peers can arrive. */
  onExhausted: () => void;
  incoming?: IncomingPeers;
  /**
   * Runs one peer and reports how it ended. Must not reject. `conn` is set
   * for a peer that connected to us; otherwise the worker connects to it.
   */
  worker: (peer: PeerAddress, conn?: PeerConnection) => Promise<PeerOutcome>;
}

/**
 * Keeps up to `limit` peer workers running, taking ready peers from the pool
 * as slots free up, when backoffs expire, and when new peers are added.
 * Incoming connections use the same slots and are closed when none is free.
 * Resolves once the queue has finished and every worker has exited.
 */
export function runPeerPool(run: PeerPoolRun): Promise<void> {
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
      unsubscribeQueue();
      resolve();
    };

    const acceptIncoming = (conn: PeerConnection): void => {
      const { address } = conn;
      if (done || queue.isFinished || running >= limit || pool.isBannedIp(address.ip)) {
        void conn.close();
        return;
      }
      running += 1;
      // The peer's source port is random, so there's no address to retry later.
      void run.worker(address, conn).then((outcome) => {
        if (outcome === 'banned') {
          pool.banIp(address.ip);
        }
        running -= 1;
        launch();
      });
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

      if (running === 0 && !pool.hasRetryable() && !run.onPeersLow && !run.incoming) {
        run.onExhausted();
      }
    }

    const unsubscribe = pool.onChange(launch);
    const unsubscribeQueue = queue.onChange(() => {
      if (queue.isFinished) {
        launch();
      }
    });
    launch();
    run.incoming?.setHandler(acceptIncoming);
  });
}
