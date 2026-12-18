import * as fs from 'fs/promises';
import * as path from 'path';
import { Announcer } from './announcer';
import { DEFAULT_DHT_BOOTSTRAP, DhtPeerFinder } from './dht';
import {
  DEFAULT_LOW_PEER_THRESHOLD,
  DownloadProgress,
  DownloadResult,
  downloadTorrent,
  PeersExhaustedError,
} from './downloader';
import { validateFilePaths } from './file-layout';
import { PeerListener } from './peer-listener';
import { PeerPool, PeerPoolOptions } from './peer-pool';
import { parseTorrentFile, TorrentMetadata } from './torrent';
import { DEFAULT_PORT, generatePeerId, isLoopbackIp, PeerAddress } from './tracker';

/** Download progress plus, while no peer is connected, when the next tracker announce is due. */
export interface ClientProgress extends DownloadProgress {
  nextAnnounceInMs?: number;
}

export type ClientEvent =
  | { type: 'metadata'; torrent: TorrentMetadata; outputPath: string }
  | { type: 'peers'; count: number }
  | { type: 'progress'; progress: ClientProgress }
  | { type: 'log'; message: string };

/** How often progress is re-emitted while nothing else changes (e.g. waiting for peers). */
const PROGRESS_TICK_MS = 1000;

export interface ClientOptions {
  /**
   * Output file, or an existing directory to place `torrent.name` in. Default:
   * `./<torrent.name>`. For a multi-file torrent, `torrent.name` is the root
   * directory the files are saved under.
   */
  out?: string;
  /**
   * Port reported to the tracker. Default 6881. With `listen`, the port to
   * listen on: if it's taken, one of the next 10 is used, and 0 lets the OS choose.
   */
  port?: number;
  /** Accept connections from peers. Default `false`. */
  listen?: boolean | { host?: string };
  /**
   * Also find peers through the DHT (never for a private torrent). Default
   * `false`. `bootstrap` lists `host:port` of nodes to start from.
   */
  dht?: boolean | { bootstrap?: readonly string[] };
  /**
   * `false` sends no UDP traffic at all: no DHT, and no `udp://` trackers.
   * Default `true`.
   */
  udp?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: ClientEvent) => void;
  trackerTimeoutMs?: number;
  /** Retries for the first tracker announce (tracker defaults when omitted). */
  trackerRetryDelaysMs?: readonly number[];
  /** Never announce more often than this. Default 30 s. */
  minAnnounceGapMs?: number;
  /** Retry delay for a tracker that fails mid-download (doubles each time). Default 30 s. */
  trackerFailureBackoffMs?: number;
  /** Fail after this long with no connected peer. Default 5 minutes. */
  peerTimeoutMs?: number;
  /** Reconnect backoff for peers that disconnect. */
  reconnect?: Omit<PeerPoolOptions, 'now' | 'accept'>;
  maxConnections?: number;
  /** Working directory used to resolve relative paths. Default `process.cwd()`. */
  cwd?: string;
}

export interface ClientResult extends DownloadResult {
  name: string;
  /** `outputPath` is a directory holding the torrent's files. */
  isMultiFile: boolean;
  elapsedMs: number;
}

/**
 * Reduces a torrent's `name` to a safe single file name. The name comes from
 * an untrusted file, so separators and `..` must never escape the target
 * directory (e.g. `../../.bashrc`).
 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).filter((part) => part !== '').pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f]/g, '');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    throw new Error(`Torrent name ${JSON.stringify(name)} is not a usable file name`);
  }
  return cleaned;
}

/**
 * Resolves where to save the download: `out` itself, or `out/<name>` when
 * `out` is an existing directory (or ends with a path separator).
 *
 * A multi-file torrent always saves into a `<name>` directory: `./<name>` by
 * default, or `<out>/<name>`.
 */
export async function resolveOutputPath(
  torrentName: string,
  out: string | undefined,
  cwd: string,
  options: { multiFile?: boolean } = {},
): Promise<string> {
  const fileName = safeFileName(torrentName);
  if (out === undefined) {
    return path.resolve(cwd, fileName);
  }
  const target = path.resolve(cwd, out);
  if (options.multiFile) {
    return path.join(target, fileName);
  }
  if (/[\\/]$/.test(out)) {
    return path.join(target, fileName);
  }
  const stat = await fs.stat(target).catch(() => undefined);
  return stat?.isDirectory() ? path.join(target, fileName) : target;
}

function describeLoadError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') return 'file not found';
  if (code === 'EISDIR') return 'is a directory';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return err instanceof Error ? err.message : String(err);
}

/**
 * Downloads a torrent: parse `.torrent` -> check file paths -> listen for
 * peers -> announce to trackers and search the DHT -> download from peers ->
 * verified file(s) on disk.
 */
export async function downloadFromTorrentFile(
  torrentPath: string,
  options: ClientOptions = {},
): Promise<ClientResult> {
  const started = Date.now();
  const cwd = options.cwd ?? process.cwd();
  const emit = options.onEvent ?? (() => undefined);

  let torrent: TorrentMetadata;
  try {
    torrent = await parseTorrentFile(path.resolve(cwd, torrentPath));
    if (torrent.isMultiFile) {
      validateFilePaths(torrent.files);
    }
  } catch (err) {
    throw new Error(`Could not load torrent file "${torrentPath}": ${describeLoadError(err)}`);
  }
  const outputPath = await resolveOutputPath(torrent.name, options.out, cwd, { multiFile: torrent.isMultiFile });
  emit({ type: 'metadata', torrent, outputPath });

  const log = (message: string): void => emit({ type: 'log', message });
  const peerId = generatePeerId();
  const listener = options.listen ? await openListener(torrent, peerId, options, log) : undefined;
  const port = listener?.port ?? (options.port || DEFAULT_PORT);

  // A tracker may list us back to ourselves; skip our own address on loopback.
  const notSelf = (peer: PeerAddress): boolean => !(peer.port === port && isLoopbackIp(peer.ip));
  const pool = new PeerPool({ ...options.reconnect, accept: notSelf });
  let verifiedBytes = 0;
  let activePeers = 0;
  const wantMorePeers = (): boolean => activePeers < DEFAULT_LOW_PEER_THRESHOLD;

  // Peers of a private torrent may come only from its trackers (BEP 27).
  const udp = options.udp ?? true;
  const useDht = udp && options.dht !== undefined && options.dht !== false && !torrent.isPrivate;
  /** Resolves once any source has given us a peer to try. */
  let onFirstPeers: () => void = () => undefined;
  const firstPeers = new Promise<void>((resolve) => (onFirstPeers = resolve));
  const addPeers = (peers: PeerAddress[]): number => {
    const added = pool.add(peers);
    if (added > 0) {
      onFirstPeers();
    }
    return added;
  };
  const dht = useDht
    ? new DhtPeerFinder(torrent.infoHash, {
        bootstrap: (typeof options.dht === 'object' ? options.dht.bootstrap : undefined) ?? DEFAULT_DHT_BOOTSTRAP,
        onPeers: addPeers,
        wantMorePeers,
        log,
      })
    : undefined;

  let announcer: Announcer | undefined;
  let completed = false;
  let tick: NodeJS.Timeout | undefined;
  try {
    /** Why the trackers gave us nothing to start with. The DHT or incoming peers may still save the download. */
    let trackerError: Error | undefined;
    let trackerAnswered = false;
    let trackersDone: Promise<void> = Promise.resolve();
    try {
      announcer = new Announcer(torrent, peerId, {
        port,
        udp,
        stats: () => ({ downloaded: verifiedBytes, left: torrent.length - verifiedBytes }),
        onPeers: (peers, url) => {
          const added = addPeers(peers);
          log(`Tracker ${url} returned ${peers.length} peer${peers.length === 1 ? '' : 's'} (${added} new or retried)`);
        },
        wantMorePeers,
        log,
        keepTrying: dht !== undefined,
        ...(options.trackerTimeoutMs !== undefined && { timeoutMs: options.trackerTimeoutMs }),
        ...(options.trackerRetryDelaysMs !== undefined && { firstRetryDelaysMs: options.trackerRetryDelaysMs }),
        ...(options.minAnnounceGapMs !== undefined && { minAnnounceGapMs: options.minAnnounceGapMs }),
        ...(options.trackerFailureBackoffMs !== undefined && { failureBackoffMs: options.trackerFailureBackoffMs }),
      });
      trackersDone = announcer.start(options.signal).then(
        (found) => {
          trackerAnswered = true;
          const peers = found.filter(notSelf);
          emit({ type: 'peers', count: peers.length });
          if (peers.length === 0) {
            trackerError = new Error('Tracker returned no peers');
          }
        },
        (err: Error) => {
          trackerError = err;
        },
      );
    } catch (err) {
      trackerError = err as Error; // no tracker we can use
    }

    dht?.start();
    // Don't let a slow tracker hold up peers we already have.
    await Promise.race([trackersDone, firstPeers]);
    if (options.signal?.aborted) {
      throw trackerError ?? new Error('Download aborted');
    }
    // With the DHT there may be peers later. With only a listener, peers can
    // still reach us if a tracker answered, since it now lists us.
    const canWait = dht !== undefined || (listener !== undefined && trackerAnswered);
    if (trackerError && !canWait) {
      throw trackerError as Error;
    }

    let latest: DownloadProgress | undefined;
    const emitProgress = (): void => {
      if (!latest) return;
      const waiting = latest.activePeers === 0 && latest.completedPieces < latest.totalPieces;
      const next = waiting ? announcer?.nextAnnounceAt() : undefined;
      emit({
        type: 'progress',
        progress: next === undefined ? latest : { ...latest, nextAnnounceInMs: Math.max(0, next - Date.now()) },
      });
    };
    tick = setInterval(emitProgress, PROGRESS_TICK_MS);

    const result = await downloadTorrent(torrent, [], {
      outputPath,
      peerId,
      pool,
      onPeersLow: () => {
        announcer?.requestMorePeers();
        dht?.requestMorePeers();
      },
      onProgress: (progress) => {
        latest = progress;
        verifiedBytes = progress.downloadedBytes;
        activePeers = progress.activePeers;
        emitProgress();
      },
      log,
      pex: !torrent.isPrivate,
      ...(listener !== undefined && { incoming: listener }),
      ...(options.signal !== undefined && { signal: options.signal }),
      ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
      ...(options.peerTimeoutMs !== undefined && { peerTimeoutMs: options.peerTimeoutMs }),
    }).catch((err: Error) => {
      // Nobody ever gave us a peer: say what went wrong with the trackers instead.
      if (err instanceof PeersExhaustedError && trackerError && pool.size === 0 && verifiedBytes === 0) {
        throw new Error(`No peers found${dht ? ' (the DHT found none either)' : ''}. ${trackerError.message}`);
      }
      throw err;
    });
    completed = true;
    return { ...result, name: torrent.name, isMultiFile: torrent.isMultiFile, elapsedMs: Date.now() - started };
  } finally {
    clearInterval(tick);
    await Promise.all([announcer?.stop(completed ? 'completed' : 'stopped'), dht?.stop(), listener?.close()]);
  }
}

/** Starts listening for peers. Not being able to is only a warning: we can still connect to others. */
async function openListener(
  torrent: TorrentMetadata,
  peerId: Buffer,
  options: ClientOptions,
  log: (message: string) => void,
): Promise<PeerListener | undefined> {
  const port = options.port ?? DEFAULT_PORT;
  try {
    const listener = await PeerListener.open({
      port,
      infoHash: torrent.infoHash,
      peerId,
      numPieces: torrent.pieceHashes.length,
      log,
      ...(typeof options.listen === 'object' && options.listen.host !== undefined && { host: options.listen.host }),
    });
    log(`Listening for peers on port ${listener.port}${port !== 0 && listener.port !== port ? ` (port ${port} is not available)` : ''}`);
    return listener;
  } catch (err) {
    log(`Not accepting incoming peers: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
