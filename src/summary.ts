import { FailureCode } from './errors';
import { Desired, LibraryEntry } from './library';
import type { PeerSource } from './peer-pool';
import { TorrentSession } from './session';

/**
 * What a torrent is doing, in one word:
 * - `starting`, `metadata`, `checking`, `downloading`, `seeding`: running.
 * - `queued`: wants to run, and waits for a download or seeding slot (`queue` says which).
 * - `done`: complete, and not seeding.
 * - `paused`: the user paused it (a complete torrent only if it seeds).
 * - `failed`: stopped by an error. `retryAt` says when it's tried again.
 *   `missingFiles` says that a finished torrent's files are gone.
 * - `stopped`: not running because the daemon isn't.
 */
export type TorrentState = 'starting' | 'metadata' | 'checking' | 'downloading' | 'seeding' | 'queued' | 'done' | 'paused' | 'failed' | 'stopped';

/** What a queued torrent waits for. */
export interface QueueInfo {
  /** A download slot, or a seeding slot for a finished torrent. */
  kind: 'download' | 'seed';
  /** Its place among the torrents waiting for the same kind of slot, from 1. */
  position: number;
  /** Torrents holding such a slot now, and how many may: `maxActiveDownloads` or `maxActiveSeeds`. */
  active: number;
  limit: number;
}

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
  /** What kind of failure `error` is, if known. */
  errorCode?: FailureCode;
  /** The last warning while running. Untrusted. */
  warning?: string;
  /** When a failed torrent is tried again. */
  retryAt?: string;
  /** Its finished files are gone (state `failed`): resuming downloads them again. */
  missingFiles?: true;
  /** While `queued`: what it waits for. */
  queue?: QueueInfo;
  /** Forced to start: it runs whatever the queue's limits, until paused. */
  forced?: true;
  /** Running, but with no peer for so long (`STALL_MS`) that it no longer holds up the queue. */
  stalled?: true;
}

/** One torrent in full, for `get`, `show` and the show view. */
export interface TorrentDetail extends TorrentSummary, Partial<LiveDetail> {
  /** For a torrent added from a magnet link. */
  magnet?: string;
  private: boolean;
  /** The rest is known once the metadata is. */
  pieceLength?: number;
  pieceCount?: number;
  /** Untrusted, from the `.torrent`. */
  comment?: string;
  createdBy?: string;
  /** Every file but padding files. `doneBytes` and `percent` are there while it runs, and once it's done. */
  files?: FileDetail[];
  trackers?: string[];
  /** `uploadedBytes ÷ size`, as in the list. */
  ratio?: number;
}

/** One file of a torrent. */
export interface FileDetail {
  /** Below the torrent's root, `/`-separated. Untrusted. */
  path: string;
  size: number;
  /** Bytes of verified pieces in this file: a piece shared with the next file counts for both once it's verified. */
  doneBytes?: number;
  /** 0 to 100. */
  percent?: number;
}

/**
 * What only a running torrent knows, from `TorrentSession.detail()`. Worked
 * out when asked, at most about once a second, never pushed.
 */
export interface LiveDetail {
  /** When this run started. */
  startedAt: string;
  /** Verified bytes downloaded and bytes uploaded by this run. */
  runDownloadedBytes: number;
  runUploadedBytes: number;
  /** Bytes thrown away: corrupt pieces, and blocks that arrived after their piece was done (end-game). */
  wastedBytes: number;
  /** Pieces that failed their hash check. */
  corruptPieces: number;
  /** The port we listen on, and the one the router forwards to it, if they differ. */
  port?: number;
  externalPort?: number;
  /** Every peer address known, connected or not. */
  knownPeers: number;
  /** Once the metadata is known. */
  pieces?: PiecesDetail;
  files?: FileDetail[];
  /** Connected peers. */
  peerList: PeerDetail[];
  /** One for each tracker we announce to, in the torrent's order. */
  trackerList: TrackerDetail[];
  /** Missing when the DHT is off, or the torrent is private. */
  dht?: DhtDetail;
  /** Missing until the download starts, and for a private torrent. */
  pex?: { peers: number };
}

export interface PiecesDetail {
  done: number;
  missing: number;
  /** Pieces being downloaded, or partly downloaded and set aside. */
  inProgress: number[];
  /** The pieces we have, as hex: the high bit of the first byte is piece 0 (BEP 3). */
  bitfield: string;
}

export type { PeerSource };

/** One connected peer. */
export interface PeerDetail {
  /** IPv6 without brackets. */
  ip: string;
  port: number;
  /** From the extension handshake, or worked out from the peer ID. Untrusted; missing when unknown. */
  client?: string;
  source: PeerSource;
  connectedAt: string;
  /** How much of the torrent the peer has, 0 to 1. */
  progress: number;
  /** Bytes per second, and bytes over this connection. */
  downloadSpeed: number;
  uploadSpeed: number;
  downloadedBytes: number;
  uploadedBytes: number;
  /** We want something it has. */
  amInterested: boolean;
  /** It won't send to us. */
  peerChoking: boolean;
  /** We won't send to it. */
  amChoking: boolean;
  /** It wants something we have. */
  peerInterested: boolean;
  /** It has our rotating upload slot. */
  optimistic: boolean;
  /** It has left a request of ours unanswered for a while. */
  snubbed: boolean;
  /** Our requests waiting for an answer. */
  requests: number;
}

export type AnnounceStatus = 'working' | 'updating' | 'error' | 'not-contacted';

export interface TrackerDetail {
  /** Untrusted. */
  url: string;
  /** From 0, as in the torrent's announce list. */
  tier: number;
  status: AnnounceStatus;
  /** When the last announce ended, and what it returned. */
  lastAnnounceAt?: string;
  peers?: number;
  seeders?: number;
  leechers?: number;
  /** Why the last announce failed. Untrusted. */
  error?: string;
  nextAnnounceAt?: string;
}

export interface DhtDetail {
  status: AnnounceStatus;
  /** Nodes that answered the last lookup, and the peers it found. */
  nodes: number;
  peers: number;
  lastLookupAt?: string;
  nextLookupAt?: string;
  error?: string;
}

/** What a running torrent adds to its library entry. */
export interface RunState {
  session: TorrentSession;
  /** Not yet in the library's totals. */
  pending: { downloadedBytes: number; uploadedBytes: number; activeSeconds: number };
  retryAt?: number;
}

/**
 * Combines a library entry with what's running, if anything. `queue` is given
 * for a torrent that waits in the queue, and `stalled` for a run that doesn't count toward it.
 */
export function summarize(
  entry: LibraryEntry,
  number: number,
  run?: RunState,
  daemonRunning = run !== undefined,
  { queue, stalled }: { queue?: QueueInfo; stalled?: boolean } = {},
): TorrentSummary {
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
    ...(entry.lastError?.code !== undefined && { errorCode: entry.lastError.code }),
    ...(entry.missingFiles && { missingFiles: true as const }),
    ...(entry.forced && { forced: true as const }),
  };
  if (queue && !run) {
    return { ...base, state: 'queued', queue };
  }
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
    ...(stalled && { stalled: true as const }),
  };
}

/** Whether a torrent finished once and still has every piece, as far as is known. */
export function isComplete(entry: Pick<LibraryEntry, 'completedAt' | 'size' | 'doneBytes'>): boolean {
  return entry.completedAt !== undefined && (entry.size === undefined || entry.doneBytes >= entry.size);
}

function offlineState(entry: LibraryEntry, daemonRunning: boolean): TorrentState {
  if (entry.missingFiles) return 'failed';
  if (isComplete(entry)) return entry.desired === 'paused' && entry.options.seed ? 'paused' : 'done';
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
