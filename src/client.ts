import * as fs from 'fs/promises';
import * as path from 'path';
import { DownloadProgress, DownloadResult, downloadTorrent } from './downloader';
import { validateFilePaths } from './file-layout';
import { parseTorrentFile, TorrentMetadata } from './torrent';
import { DEFAULT_PORT, generatePeerId, requestPeers } from './tracker';

export type ClientEvent =
  | { type: 'metadata'; torrent: TorrentMetadata; outputPath: string }
  | { type: 'peers'; count: number }
  | { type: 'progress'; progress: DownloadProgress }
  | { type: 'log'; message: string };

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
  const { peers } = await requestPeers(torrent, peerId, options.port ?? DEFAULT_PORT, {
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.trackerTimeoutMs !== undefined && { timeoutMs: options.trackerTimeoutMs }),
  });
  emit({ type: 'peers', count: peers.length });
  if (peers.length === 0) {
    throw new Error('Tracker returned no peers');
  }

  const result = await downloadTorrent(torrent, peers, {
    outputPath,
    peerId,
    onProgress: (progress) => emit({ type: 'progress', progress }),
    log: (message) => emit({ type: 'log', message }),
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
  });

  return { ...result, name: torrent.name, isMultiFile: torrent.isMultiFile, elapsedMs: Date.now() - started };
}
