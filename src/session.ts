import * as path from 'path';
import { ClientEvent, ClientProgress, ClientResult } from './client';
import { CheckProgress } from './downloader';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { printable } from './theme';
import { TorrentMetadata } from './torrent';
import { errorMessage, FailureCode, failureCode } from './errors';
import type { LiveDetail, PiecesDetail } from './summary';

/** Speeds are averaged over this long. */
export const SPEED_WINDOW_MS = 5000;

/** A moving average of how fast a total grows. */
export class SpeedMeter {
  private readonly samples: Array<{ time: number; total: number }> = [];

  add(time: number, total: number): void {
    this.samples.push({ time, total });
    while (this.samples.length > 2 && (this.samples[0] as { time: number }).time < time - SPEED_WINDOW_MS) {
      this.samples.shift();
    }
  }

  /** Forgets the past, for example when the total starts to mean something else. */
  reset(): void {
    this.samples.length = 0;
  }

  /** Per second, over the recent window. */
  speed(): number {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.time <= first.time) {
      return 0;
    }
    return ((last.total - first.total) / (last.time - first.time)) * 1000;
  }
}

export type SessionStatus =
  | 'starting'
  /** A magnet link's metadata is being fetched. */
  | 'metadata'
  /** An earlier run's partial download is being checked. */
  | 'checking'
  | 'downloading'
  | 'seeding'
  | 'done'
  | 'failed'
  /** Stopped by the user before it was done. */
  | 'stopped';

/** Everything a display needs to know about one torrent, kept up to date from its events. */
export class TorrentSession {
  status: SessionStatus = 'starting';
  /** Safe to print. */
  name: string;
  torrent: TorrentMetadata | undefined;
  outputPath: string | undefined;
  progress: ClientProgress | undefined;
  check: CheckProgress | undefined;
  /** Peers the trackers returned at the start. */
  trackerPeers: number | undefined;
  result: ClientResult | undefined;
  error: string | undefined;
  /** What kind of failure it was, if known. */
  failure: FailureCode | undefined;
  /** The error itself. */
  failedWith: unknown;
  /** Where the partial download was kept. */
  keptPath: string | undefined;
  /** The last warning, safe to print. */
  lastWarning: string | undefined;
  readonly downloadSpeed = new SpeedMeter();
  readonly uploadSpeed = new SpeedMeter();
  /** Aborting it stops this torrent only. */
  readonly controller = new AbortController();
  readonly startedAt: number;
  private snapshot: ((fresh?: boolean) => LiveDetail) | undefined;

  constructor(
    /** Where it comes from: a `.torrent` path or a magnet link. */
    readonly source: string,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
    this.name = initialName(source);
  }

  get isActive(): boolean {
    return !['done', 'failed', 'stopped'].includes(this.status);
  }

  /** Download progress from 0 to 1, as far as it's known. */
  get downloadFraction(): number {
    const p = this.progress;
    if (this.status === 'done' || this.status === 'seeding') return 1;
    return p && p.totalBytes > 0 ? p.downloadedBytes / p.totalBytes : 0;
  }

  /** Bytes uploaded by this run, as a fraction of the torrent's size. Can pass 1. */
  get uploadFraction(): number {
    const size = this.torrent?.length ?? 0;
    return size > 0 ? (this.progress?.uploadedBytes ?? 0) / size : 0;
  }

  /**
   * Peers, trackers, files and pieces, while the torrent runs: worked out
   * now, so ask only while showing them, and at most about once a second.
   */
  detail(): LiveDetail | undefined {
    return this.isActive ? this.snapshot?.() : undefined;
  }

  /** The pieces it has now, also once it has stopped: to save for when it isn't running. */
  pieces(): PiecesDetail | undefined {
    return this.snapshot?.(true).pieces;
  }

  handle(event: ClientEvent): void {
    const time = this.now();
    switch (event.type) {
      case 'snapshot':
        this.snapshot = event.snapshot;
        break;
      case 'magnet':
        this.status = 'metadata';
        break;
      case 'metadata':
        this.torrent = event.torrent;
        this.name = printable(event.torrent.name) || this.name;
        this.outputPath = event.outputPath;
        this.status = 'downloading';
        break;
      case 'checking':
        this.check = event.progress;
        this.status = event.progress.checkedPieces < event.progress.totalPieces ? 'checking' : 'downloading';
        break;
      case 'peers':
        this.trackerPeers = event.count;
        break;
      case 'progress':
        if (event.progress.seeding && !this.progress?.seeding) {
          this.status = 'seeding';
        }
        this.progress = event.progress;
        this.downloadSpeed.add(time, event.progress.downloadedBytes);
        this.uploadSpeed.add(time, event.progress.uploadedBytes);
        break;
      case 'complete':
        this.result = event.result;
        this.status = 'seeding'; // until the client returns, which it does at once without seeding
        break;
      case 'kept':
        this.keptPath = event.path;
        break;
      case 'log':
        if (event.level === 'warning') {
          this.lastWarning = printable(event.message);
        }
        break;
    }
  }

  /** The client has returned. */
  succeeded(result: ClientResult): void {
    this.result = result;
    this.status = 'done';
  }

  /** The client has failed. */
  failed(err: unknown): void {
    if (this.controller.signal.aborted) {
      this.status = 'stopped';
    } else {
      this.status = 'failed';
      this.error = errorMessage(err);
      this.failure = failureCode(err);
      this.failedWith = err;
    }
  }
}

function initialName(source: string): string {
  if (isMagnetLink(source)) {
    try {
      const magnet = parseMagnetLink(source);
      return printable(magnet.displayName ?? '') || magnet.infoHashHex;
    } catch {
      return 'magnet link';
    }
  }
  return printable(path.basename(source).replace(/\.torrent$/i, '')) || source;
}
