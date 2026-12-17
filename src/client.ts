import * as fs from 'fs/promises';
import * as path from 'path';
import { Announcer } from './announcer';
import { DEFAULT_LOW_PEER_THRESHOLD, DownloadProgress, DownloadResult, downloadTorrent } from './downloader';
import { validateFilePaths } from './file-layout';
import { PeerPool, PeerPoolOptions } from './peer-pool';
import { parseTorrentFile, TorrentMetadata } from './torrent';
import { DEFAULT_PORT, generatePeerId, PeerAddress } from './tracker';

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
  /** Port reported to the tracker. Default 6881. */
  port?: number;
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
  reconnect?: Omit<PeerPoolOptions, 'now'>;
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
 * Downloads a torrent: parse `.torrent` -> check file paths -> announce to
 * tracker -> download from peers -> verified file(s) on disk.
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

  const peerId = generatePeerId();
  const port = options.port ?? DEFAULT_PORT;
  // A tracker may list us back to ourselves; skip our own address on loopback.
  const notSelf = (peers: PeerAddress[]): PeerAddress[] =>
    peers.filter((p) => !(p.port === port && /^(127\.|::1$|localhost$)/.test(p.ip)));

  const pool = new PeerPool(options.reconnect);
  let verifiedBytes = 0;
  let activePeers = 0;
  const announcer = new Announcer(torrent, peerId, {
    port,
    stats: () => ({ downloaded: verifiedBytes, left: torrent.length - verifiedBytes }),
    onPeers: (peers, url) => {
      const added = pool.add(notSelf(peers));
      emit({ type: 'log', message: `Tracker ${url} returned ${peers.length} peer${peers.length === 1 ? '' : 's'} (${added} new or retried)` });
    },
    wantMorePeers: () => activePeers < DEFAULT_LOW_PEER_THRESHOLD,
    log: (message) => emit({ type: 'log', message }),
    ...(options.trackerTimeoutMs !== undefined && { timeoutMs: options.trackerTimeoutMs }),
    ...(options.trackerRetryDelaysMs !== undefined && { firstRetryDelaysMs: options.trackerRetryDelaysMs }),
    ...(options.minAnnounceGapMs !== undefined && { minAnnounceGapMs: options.minAnnounceGapMs }),
    ...(options.trackerFailureBackoffMs !== undefined && { failureBackoffMs: options.trackerFailureBackoffMs }),
  });

  let completed = false;
  let tick: NodeJS.Timeout | undefined;
  try {
    const peers = notSelf(await announcer.start(options.signal));
    emit({ type: 'peers', count: peers.length });
    if (peers.length === 0) {
      throw new Error('Tracker returned no peers');
    }

    let latest: DownloadProgress | undefined;
    const emitProgress = (): void => {
      if (!latest) return;
      const next = latest.activePeers === 0 ? announcer.nextAnnounceAt() : undefined;
      emit({
        type: 'progress',
        progress: next === undefined ? latest : { ...latest, nextAnnounceInMs: Math.max(0, next - Date.now()) },
      });
    };
    tick = setInterval(emitProgress, PROGRESS_TICK_MS);

    const result = await downloadTorrent(torrent, peers, {
      outputPath,
      peerId,
      pool,
      onPeersLow: () => announcer.requestMorePeers(),
      onProgress: (progress) => {
        latest = progress;
        verifiedBytes = progress.downloadedBytes;
        activePeers = progress.activePeers;
        emitProgress();
      },
      log: (message) => emit({ type: 'log', message }),
      ...(options.signal !== undefined && { signal: options.signal }),
      ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
      ...(options.peerTimeoutMs !== undefined && { peerTimeoutMs: options.peerTimeoutMs }),
    });
    completed = true;
    return { ...result, name: torrent.name, isMultiFile: torrent.isMultiFile, elapsedMs: Date.now() - started };
  } finally {
    clearInterval(tick);
    await announcer.stop(completed ? 'completed' : 'stopped');
  }
}
