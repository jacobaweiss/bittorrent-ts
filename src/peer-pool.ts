import { formatPeer, PeerAddress } from './tracker';

/** Wait before reconnecting to a peer after its N-th failure in a row: 15 s, 30 s, 60 s, ... */
export const DEFAULT_RECONNECT_BASE_MS = 15_000;
export const DEFAULT_RECONNECT_MAX_MS = 5 * 60_000;
/** Stop retrying a peer after this many failures in a row, until a tracker lists it again. */
export const DEFAULT_MAX_PEER_FAILURES = 5;
/** Most addresses remembered, so peer exchange and the DHT can't grow the pool without bound. */
export const DEFAULT_MAX_POOL_SIZE = 2_000;

export type PeerState = 'new' | 'connecting' | 'backoff' | 'gave-up' | 'banned';

/** Where we first heard of a peer: shown in the peer list. A peer that connected to us is `incoming`. */
export type PeerSource = 'tracker' | 'dht' | 'pex' | 'magnet' | 'incoming';

export interface PeerPoolOptions {
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  maxFailures?: number;
  maxSize?: number;
  /** Addresses for which this returns `false` are never added. */
  accept?: (peer: PeerAddress) => boolean;
  now?: () => number;
}

/** How a peer's worker ended. */
export type PeerOutcome =
  /** Connected and delivered at least one verified piece: failures reset, retry after the base delay. */
  | 'productive'
  /** Failed to connect, or connected but delivered nothing. */
  | 'failed'
  /** Sent corrupt data: never retried this session. */
  | 'banned';

interface Entry {
  address: PeerAddress;
  source: PeerSource | undefined;
  state: PeerState;
  failures: number;
  retryAt: number;
}

/**
 * Every peer address the session knows about, and when each may be tried
 * (again). Addresses can be added at any time (tracker re-announces, peer
 * exchange, the DHT); the downloader takes ready peers with `take()` and
 * reports back with `release()`. Listeners added with `onChange` hear about
 * new addresses.
 */
export class PeerPool {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxFailures: number;
  private readonly maxSize: number;
  private readonly accept: (peer: PeerAddress) => boolean;
  private readonly bannedIps = new Set<string>();
  private readonly now: () => number;

  constructor(options: PeerPoolOptions = {}) {
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_PEER_FAILURES;
    this.maxSize = options.maxSize ?? DEFAULT_MAX_POOL_SIZE;
    this.accept = options.accept ?? (() => true);
    this.now = options.now ?? Date.now;
  }

  /** Total addresses known, in any state. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Adds addresses. New ones become ready to try; one we had given up on
   * becomes ready again (the source still lists it). Others are unchanged.
   * When the pool is full, new addresses only replace ones we gave up on.
   * Returns how many became ready. `source` is remembered for new addresses.
   */
  add(peers: readonly PeerAddress[], source?: PeerSource): number {
    let added = 0;
    for (const address of peers) {
      const key = formatPeer(address);
      const entry = this.entries.get(key);
      if (!entry) {
        if (!this.accept(address) || !this.makeRoom()) {
          continue;
        }
        this.entries.set(key, { address, source, state: 'new', failures: 0, retryAt: 0 });
        added += 1;
      } else if (entry.state === 'gave-up') {
        entry.state = 'new';
        entry.failures = 0;
        added += 1;
      }
    }
    if (added > 0) {
      this.listeners.forEach((listener) => listener());
    }
    return added;
  }

  private makeRoom(): boolean {
    if (this.entries.size < this.maxSize) {
      return true;
    }
    for (const [key, entry] of this.entries) {
      if (entry.state === 'gave-up') {
        this.entries.delete(key);
        return true;
      }
    }
    return false;
  }

  /** Every address known, except banned ones. */
  addresses(): PeerAddress[] {
    return [...this.entries.values()].filter((e) => e.state !== 'banned').map((e) => e.address);
  }

  /** Adds every address `other` knows, except banned ones, keeping where each came from. */
  addFrom(other: PeerPool): number {
    const bySource = new Map<PeerSource | undefined, PeerAddress[]>();
    for (const { address, source, state } of other.entries.values()) {
      if (state === 'banned') continue;
      const list = bySource.get(source) ?? [];
      list.push(address);
      bySource.set(source, list);
    }
    let added = 0;
    bySource.forEach((addresses, source) => (added += this.add(addresses, source)));
    return added;
  }

  /** Where `peer` came from, if the pool knows. */
  sourceOf(peer: PeerAddress): PeerSource | undefined {
    return this.entries.get(formatPeer(peer))?.source;
  }

  /** Never tries `peer` again, and refuses incoming connections from its IP address. */
  ban(peer: PeerAddress): void {
    const entry = this.entries.get(formatPeer(peer));
    if (entry) {
      entry.state = 'banned';
    }
    this.banIp(peer.ip);
  }

  /** Refuses incoming connections from `ip` for the rest of the session. */
  banIp(ip: string): void {
    this.bannedIps.add(ip);
  }

  isBannedIp(ip: string): boolean {
    return this.bannedIps.has(ip);
  }

  /** Calls `listener` whenever `add()` makes a peer ready. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Returns a peer that may be tried now, marking it `connecting`: never-tried
   * peers first (in the order added), then peers whose backoff has expired.
   */
  take(): PeerAddress | undefined {
    const now = this.now();
    let best: Entry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.state === 'new') {
        best = entry;
        break;
      }
      if (entry.state === 'backoff' && entry.retryAt <= now && (!best || entry.retryAt < best.retryAt)) {
        best = entry;
      }
    }
    if (best) {
      best.state = 'connecting';
    }
    return best?.address;
  }

  /** Reports how a peer taken with `take()` ended, and schedules any retry. */
  release(peer: PeerAddress, outcome: PeerOutcome): void {
    const entry = this.entries.get(formatPeer(peer));
    if (!entry || entry.state !== 'connecting') {
      return;
    }
    if (outcome === 'banned') {
      this.ban(peer);
      return;
    }
    entry.failures = outcome === 'productive' ? 0 : entry.failures + 1;
    if (entry.failures >= this.maxFailures) {
      entry.state = 'gave-up';
      return;
    }
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.max(0, entry.failures - 1));
    entry.state = 'backoff';
    entry.retryAt = this.now() + delay;
  }

  /** When the next peer in backoff becomes ready, or `undefined` if none is waiting. */
  nextRetryAt(): number | undefined {
    let next: number | undefined;
    for (const entry of this.entries.values()) {
      if (entry.state === 'backoff' && (next === undefined || entry.retryAt < next)) {
        next = entry.retryAt;
      }
    }
    return next;
  }

  /** Whether any peer is ready now or will be after a backoff. */
  hasRetryable(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.state === 'new' || entry.state === 'backoff') {
        return true;
      }
    }
    return false;
  }

  stateOf(peer: PeerAddress): PeerState | undefined {
    return this.entries.get(formatPeer(peer))?.state;
  }
}
