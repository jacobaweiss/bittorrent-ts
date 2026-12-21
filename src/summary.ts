import { Desired, LibraryEntry } from './library';
import { TorrentSession } from './session';

/**
 * What a torrent is doing, in one word:
 * - `starting`, `metadata`, `checking`, `downloading`, `seeding`: running.
 * - `done`: complete, and not seeding.
 * - `paused`: the user paused it.
 * - `failed`: stopped by an error. `retryAt` says when it's tried again.
 * - `stopped`: not running because the daemon isn't.
 */
export type TorrentState = 'starting' | 'metadata' | 'checking' | 'downloading' | 'seeding' | 'done' | 'paused' | 'failed' | 'stopped';

/** One torrent, as the daemon reports it to commands. Plain JSON. */
export interface TorrentSummary {
  /** Its number in the list, from 1. */
  number: number;
  infoHash: string;
  /** Untrusted: clean it with `printable()` before printing. */
  name: string;
  state: TorrentState;
  desired: Desired;
  seed: boolean;
  source: 'torrent' | 'magnet';
  /** Bytes, once the metadata is known. */
  size?: number;
  /** Verified bytes on disk. */
  doneBytes: number;
  /** While `checking`: how much of the partial download has been checked, 0 to 100. */
  checkPercent?: number;
  /** Bytes per second; 0 when not running. */
  downloadSpeed: number;
  uploadSpeed: number;
  /** Connected peers, while running. */
  peers?: number;
  /** No peer connected: when the next tracker announce is due. */
  nextAnnounceInMs?: number;
  /** Time left at the current speed, while downloading. */
  etaSeconds?: number;
  /** Over every run. */
  downloadedBytes: number;
  uploadedBytes: number;
  activeSeconds: number;
  outputDir: string;
  outputPath?: string;
  addedAt: string;
  completedAt?: string;
  /** Why it last failed. Untrusted. */
  error?: string;
  /** The last warning while running. Untrusted. */
  warning?: string;
  /** When a failed torrent is tried again. */
  retryAt?: string;
}

/** One torrent in full, for `get` and `show`. */
export interface TorrentDetail extends TorrentSummary {
  /** For a torrent added from a magnet link. */
  magnet?: string;
  private: boolean;
  /** The rest is known once the metadata is. */
  pieceLength?: number;
  pieceCount?: number;
  /** Paths below the torrent's root, `/`-separated. Untrusted. */
  files?: Array<{ path: string; size: number }>;
  trackers?: string[];
}

/** What a running torrent adds to its library entry. */
export interface RunState {
  session: TorrentSession;
  /** Not yet in the library's totals. */
  pending: { downloadedBytes: number; uploadedBytes: number; activeSeconds: number };
  retryAt?: number;
}

/** Combines a library entry with what's running, if anything. */
export function summarize(entry: LibraryEntry, number: number, run?: RunState, daemonRunning = run !== undefined): TorrentSummary {
  const base: TorrentSummary = {
    number,
    infoHash: entry.infoHash,
    name: entry.name,
    state: offlineState(entry, daemonRunning),
    desired: entry.desired,
    seed: entry.options.seed,
    source: entry.source.kind,
    ...(entry.size !== undefined && { size: entry.size }),
    doneBytes: entry.doneBytes,
    downloadSpeed: 0,
    uploadSpeed: 0,
    downloadedBytes: entry.totals.downloadedBytes + (run?.pending.downloadedBytes ?? 0),
    uploadedBytes: entry.totals.uploadedBytes + (run?.pending.uploadedBytes ?? 0),
    activeSeconds: entry.totals.activeSeconds + (run?.pending.activeSeconds ?? 0),
    outputDir: entry.outputDir,
    ...(entry.outputPath !== undefined && { outputPath: entry.outputPath }),
    addedAt: entry.addedAt,
    ...(entry.completedAt !== undefined && { completedAt: entry.completedAt }),
    ...(entry.lastError !== undefined && { error: entry.lastError.message }),
  };
  if (!run) {
    return base;
  }
  if (run.retryAt !== undefined) {
    return { ...base, state: 'failed', retryAt: new Date(run.retryAt).toISOString() };
  }
  const { session } = run;
  const state = runningState(session);
  if (state === undefined) {
    return base;
  }
  const p = session.progress;
  const downloadSpeed = state === 'downloading' ? session.downloadSpeed.speed() : 0;
  const size = session.torrent?.length ?? entry.size;
  const doneBytes = state === 'seeding' && size !== undefined ? size : (p?.downloadedBytes ?? entry.doneBytes);
  const check = session.check;
  return {
    ...base,
    state,
    ...(size !== undefined && { size }),
    doneBytes,
    downloadSpeed,
    uploadSpeed: session.uploadSpeed.speed(),
    ...(p !== undefined && { peers: p.activePeers }),
    ...(p?.nextAnnounceInMs !== undefined && p.activePeers === 0 && { nextAnnounceInMs: p.nextAnnounceInMs }),
    ...(state === 'checking' && check && { checkPercent: Math.floor((check.checkedPieces / Math.max(1, check.totalPieces)) * 100) }),
    ...(downloadSpeed > 0 && size !== undefined && { etaSeconds: Math.round((size - doneBytes) / downloadSpeed) }),
    ...(session.lastWarning !== undefined && { warning: session.lastWarning }),
  };
}

function offlineState(entry: LibraryEntry, daemonRunning: boolean): TorrentState {
  if (entry.completedAt !== undefined) return 'done';
  if (entry.desired === 'paused') return 'paused';
  if (entry.lastError !== undefined) return 'failed';
  return daemonRunning ? 'starting' : 'stopped';
}

/** The state of a session that's running; undefined once it has stopped. */
function runningState(session: TorrentSession): TorrentState | undefined {
  switch (session.status) {
    case 'starting':
    case 'metadata':
    case 'checking':
    case 'downloading':
    case 'seeding':
      return session.status;
    default:
      return undefined;
  }
}
