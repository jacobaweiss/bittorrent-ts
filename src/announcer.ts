import {
  announce,
  AnnounceEvent,
  AnnounceOptions,
  allTrackersFailedError,
  DEFAULT_PORT,
  DEFAULT_TRACKER_RETRY_DELAYS_MS,
  MAX_CONCURRENT_ANNOUNCES,
  mapWithLimit,
  mergePeers,
  noTrackerError,
  PeerAddress,
  selectTrackerUrls,
  TrackerResponse,
  TrackerResult,
  TrackerSelection,
  TrackerTorrent,
} from './tracker';
import { Log } from './log';
import type { TrackerDetail } from './summary';
import { errorMessage } from './errors';

/** Never announce to a tracker more often than this, whatever it asks for. */
export const DEFAULT_MIN_ANNOUNCE_GAP_MS = 30_000;
/** Retry a tracker that failed mid-download after 30 s, 60 s, 120 s, ... */
export const DEFAULT_FAILURE_BACKOFF_MS = 30_000;
export const DEFAULT_FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
/** The final `completed`/`stopped` announce must never hold up exit for longer than this. */
export const DEFAULT_STOP_TIMEOUT_MS = 1_500;

export interface AnnouncerOptions extends TrackerSelection {
  /** The port peers can reach us on. A function is asked before every announce. */
  port?: number | (() => number);
  /** Current totals reported to trackers. `uploaded` is 0 if left out. */
  stats: () => { downloaded: number; left: number; uploaded?: number };
  /** Receives each tracker's peers as soon as it answers, from the first announce on. */
  onPeers?: (peers: PeerAddress[], trackerUrl: string) => void;
  /**
   * Whether the download still wants more peers. After an early announce
   * (`requestMorePeers`), the announcer keeps announcing early, with a
   * growing gap, while this returns `true`.
   */
  wantMorePeers?: () => boolean;
  /** Receives tracker failures and `warning message`s. */
  log?: Log;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Retries for the first announce (tracker defaults when omitted). Later announces use backoff instead. */
  firstRetryDelaysMs?: readonly number[];
  /** Keep retrying in the background when every tracker fails the first announce. Default `false`. */
  keepTrying?: boolean;
  numwant?: number;
  minAnnounceGapMs?: number;
  failureBackoffMs?: number;
  failureBackoffMaxMs?: number;
  stopTimeoutMs?: number;
}

interface TrackerState {
  url: string;
  tier: number;
  /** Whether an announce has succeeded, so `event=started` has been delivered. */
  started: boolean;
  trackerId?: string;
  intervalMs: number;
  minIntervalMs: number;
  lastAttemptAt: number;
  failures: number;
  /** Gap before the next early announce while more peers are wanted; doubles each time. */
  earlyGapMs: number;
  inFlight: boolean;
  timer: NodeJS.Timeout | undefined;
  nextAt: number | undefined;
  /** When the last announce ended, and how. */
  lastDoneAt?: number;
  last?: { response: TrackerResponse } | { error: string };
}

/**
 * Talks to every HTTP(S) and UDP tracker of a torrent for the length of a download:
 * the first announce (`event=started`), regular re-announces on each
 * tracker's `interval` (never more often than `min interval` or
 * `minAnnounceGapMs`), early announces when the download is short of peers,
 * backoff after failures, and a best-effort final `completed`/`stopped`.
 */
export class Announcer {
  private readonly trackers: TrackerState[];
  private readonly controller = new AbortController();
  private stopped = false;
  private readonly gapMs: number;

  constructor(
    private readonly torrent: TrackerTorrent,
    private readonly peerId: Buffer,
    private readonly options: AnnouncerOptions,
  ) {
    this.gapMs = options.minAnnounceGapMs ?? DEFAULT_MIN_ANNOUNCE_GAP_MS;
    const urls = selectTrackerUrls(torrent, options);
    if (urls.length === 0) {
      throw noTrackerError(options);
    }
    const tierOf = (url: string): number => Math.max(0, torrent.announceList?.findIndex((tier) => tier.includes(url)) ?? 0);
    this.trackers = urls.map((url) => ({
      url,
      tier: tierOf(url),
      started: false,
      intervalMs: 0,
      minIntervalMs: 0,
      lastAttemptAt: 0,
      failures: 0,
      earlyGapMs: this.gapMs,
      inFlight: false,
      timer: undefined,
      nextAt: undefined,
    }));
  }

  /**
   * Announces `event=started` to every tracker (with retries) and, once all
   * have answered or failed, returns the merged peers. `onPeers` gets each
   * tracker's peers without waiting for the others. Succeeds if any tracker answers; trackers that failed are
   * retried later in the background. Throws if every tracker fails; with
   * `keepTrying` they're still retried in the background until `stop()`.
   */
  async start(signal?: AbortSignal): Promise<PeerAddress[]> {
    const onAbort = (): void => this.controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const results = await mapWithLimit(this.trackers, MAX_CONCURRENT_ANNOUNCES, (t) =>
        this.attempt(t, this.options.firstRetryDelaysMs ?? DEFAULT_TRACKER_RETRY_DELAYS_MS),
      );
      if (signal?.aborted || this.stopped) {
        this.clearTimers();
        throw new Error('Tracker request aborted');
      }
      const responses = results.flatMap((r) => ('response' in r ? [r.response] : []));
      if (responses.length === 0) {
        if (!this.options.keepTrying) {
          this.clearTimers();
        }
        throw allTrackersFailedError(results);
      }
      return mergePeers(responses.map((r) => r.peers));
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Asks for peers soon: moves each tracker's next announce up to the
   * earliest time its `min interval` (and `minAnnounceGapMs`) allows.
   */
  requestMorePeers(): void {
    if (this.stopped) {
      return;
    }
    const now = Date.now();
    for (const t of this.trackers) {
      if (t.inFlight || t.failures > 0) {
        continue; // an answer is on its way, or the tracker is in failure backoff
      }
      const earliest = t.lastAttemptAt + Math.max(t.minIntervalMs, this.gapMs);
      if (t.nextAt === undefined || earliest < t.nextAt) {
        this.schedule(t, Math.max(now, earliest));
      }
    }
  }

  /** When the next announce is due (ms since epoch), if one is scheduled. */
  nextAnnounceAt(): number | undefined {
    const times = this.trackers.flatMap((t) => (t.nextAt !== undefined && !t.inFlight ? [t.nextAt] : []));
    return times.length > 0 ? Math.min(...times) : undefined;
  }

  /** How each tracker is doing, for the show view. */
  snapshot(): TrackerDetail[] {
    const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());
    return this.trackers.map((t) => {
      const last = t.last;
      const lastAnnounceAt = iso(t.lastDoneAt);
      const nextAnnounceAt = t.inFlight ? undefined : iso(t.nextAt);
      return {
        url: t.url,
        tier: t.tier,
        status: t.inFlight ? 'updating' : last === undefined ? 'not-contacted' : 'error' in last ? 'error' : 'working',
        ...(lastAnnounceAt !== undefined && { lastAnnounceAt }),
        ...(last !== undefined && 'error' in last && { error: last.error }),
        ...(last !== undefined && 'response' in last && {
          peers: last.response.peers.length,
          ...(last.response.seeders !== undefined && { seeders: last.response.seeders }),
          ...(last.response.leechers !== undefined && { leechers: last.response.leechers }),
        }),
        ...(nextAnnounceAt !== undefined && { nextAnnounceAt }),
      };
    });
  }

  /**
   * Tells every tracker that heard `started` that the download is complete,
   * and goes on announcing (for seeding). Best effort: never throws.
   */
  async announceCompleted(): Promise<void> {
    if (!this.stopped) {
      await this.sendEvent('completed', this.options.timeoutMs, this.controller.signal);
    }
  }

  /**
   * Stops all announcing and tells every tracker that heard `started` that we
   * are done (`completed`) or leaving (`stopped`). Never throws, and never
   * takes longer than `stopTimeoutMs`.
   */
  async stop(event: Extract<AnnounceEvent, 'completed' | 'stopped'>): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.clearTimers();
    this.controller.abort();
    await this.sendEvent(event, this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  }

  private async sendEvent(event: AnnounceEvent, timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    await Promise.all(
      this.trackers
        .filter((t) => t.started)
        .map((t) =>
          announce(this.torrent, this.peerId, t.url, this.port, {
            ...this.announceParams(t),
            event,
            ...(timeoutMs !== undefined && { timeoutMs }),
            retryDelaysMs: [],
            ...(signal !== undefined && { signal }),
          }).catch(() => undefined),
        ),
    );
  }

  private get port(): number {
    const { port = DEFAULT_PORT } = this.options;
    return typeof port === 'function' ? port() : port;
  }

  private announceParams(t: TrackerState): AnnounceOptions {
    const { downloaded, left, uploaded = 0 } = this.options.stats();
    return {
      uploaded,
      downloaded,
      left,
      ...(this.options.numwant !== undefined && { numwant: this.options.numwant }),
      ...(this.options.timeoutMs !== undefined && { timeoutMs: this.options.timeoutMs }),
      ...(t.trackerId !== undefined && { trackerId: t.trackerId }),
    };
  }

  /** Announces to one tracker, passes its peers on, and schedules its next announce. */
  private async attempt(t: TrackerState, retryDelaysMs: readonly number[]): Promise<TrackerResult> {
    t.inFlight = true;
    t.nextAt = undefined;
    t.lastAttemptAt = Date.now();
    try {
      const response = await announce(this.torrent, this.peerId, t.url, this.port, {
        ...this.announceParams(t),
        ...(!t.started && { event: 'started' as const }),
        retryDelaysMs,
        signal: this.controller.signal,
      });
      if (!this.stopped) {
        t.last = { response };
        t.lastDoneAt = Date.now();
        this.onSuccess(t, response);
        this.options.onPeers?.(response.peers, t.url);
      }
      return { url: t.url, response };
    } catch (err) {
      const message = errorMessage(err);
      if (!this.stopped && !this.controller.signal.aborted) {
        t.last = { error: message };
        t.lastDoneAt = Date.now();
        this.onFailure(t, message);
      }
      return { url: t.url, error: message };
    } finally {
      t.inFlight = false;
    }
  }

  private onSuccess(t: TrackerState, response: TrackerResponse): void {
    t.started = true;
    t.failures = 0;
    t.intervalMs = response.interval * 1000;
    t.minIntervalMs = (response.minInterval ?? 0) * 1000;
    if (response.trackerId !== undefined) {
      t.trackerId = response.trackerId;
    }
    if (response.warning !== undefined) {
      this.options.log?.(`Tracker ${t.url} warning: ${response.warning}`, 'warning');
    }
    const floor = Math.max(t.minIntervalMs, this.gapMs);
    let delay = Math.max(t.intervalMs, floor);
    if (this.options.wantMorePeers?.()) {
      delay = Math.min(delay, Math.max(t.earlyGapMs, floor));
      t.earlyGapMs = Math.min(t.earlyGapMs * 2, Math.max(t.intervalMs, floor));
    } else {
      t.earlyGapMs = this.gapMs;
    }
    this.schedule(t, Date.now() + delay);
  }

  private onFailure(t: TrackerState, message: string): void {
    t.failures += 1;
    const base = this.options.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
    const max = this.options.failureBackoffMaxMs ?? DEFAULT_FAILURE_BACKOFF_MAX_MS;
    const delay = Math.min(max, base * 2 ** (t.failures - 1));
    this.options.log?.(`Tracker ${t.url} failed: ${message} (retrying in ${Math.round(delay / 1000)} s)`, 'warning');
    this.schedule(t, Date.now() + delay);
  }

  private schedule(t: TrackerState, at: number): void {
    clearTimeout(t.timer);
    t.nextAt = at;
    t.timer = setTimeout(() => {
      t.timer = undefined;
      void this.attempt(t, []); // later announces rely on the failure backoff instead of retries
    }, Math.max(0, at - Date.now()));
  }

  private clearTimers(): void {
    for (const t of this.trackers) {
      clearTimeout(t.timer);
      t.timer = undefined;
      t.nextAt = undefined;
    }
  }
}
