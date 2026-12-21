import * as crypto from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import { asBuffer, asDict, asList, asNumber, asString, decode } from './bencode';
import { TorrentMetadata } from './torrent';
import { udpAnnounce, UdpTrackerFailure, UdpTrackerTimeoutError, UdpTrackerUrlError } from './udp-tracker';

export const PEER_ID_LENGTH = 20;
export const INFO_HASH_LENGTH = 20;
export const DEFAULT_PEER_ID_PREFIX = '-BT0001-';
export const DEFAULT_PORT = 6881;

export type AnnounceEvent = 'started' | 'completed' | 'stopped';

export interface BuildTrackerUrlOptions {
  port?: number;
  uploaded?: number;
  downloaded?: number;
  left?: number;
  compact?: boolean | 0 | 1;
  announceUrl?: string;
  /** `started` on the first announce, `completed`/`stopped` at the end; omitted for regular announces. */
  event?: AnnounceEvent;
  /** How many peers to ask for. Omitted when undefined. */
  numwant?: number;
  /** Echoed back to a tracker that sent a `tracker id`. */
  trackerId?: string;
}

/**
 * Generates a 20-byte BitTorrent `peer_id` with an ASCII client prefix
 * followed by cryptographically random bytes.
 */
export function generatePeerId(prefix = DEFAULT_PEER_ID_PREFIX): Buffer {
  const prefixBuf = Buffer.from(prefix, 'utf8');
  if (prefixBuf.length > PEER_ID_LENGTH) {
    throw new Error(
      `Peer ID prefix must be at most ${PEER_ID_LENGTH} bytes, got ${prefixBuf.length}`,
    );
  }
  const randomLength = PEER_ID_LENGTH - prefixBuf.length;
  const randomBytes = crypto.randomBytes(randomLength);
  return Buffer.concat([prefixBuf, randomBytes]);
}

function isUnreservedByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

/**
 * Percent-encodes raw bytes per RFC 3986 / BitTorrent tracker requirements.
 * Unreserved ASCII bytes (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`) remain literal;
 * all other bytes are encoded as `%xx` lowercase hex without UTF-8 conversion.
 */
export function percentEncodeBuffer(buf: Buffer): string {
  let encoded = '';
  for (const byte of buf) {
    if (isUnreservedByte(byte)) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `%${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return encoded;
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid "${name}": must be a non-negative integer`);
  }
}

/** Checks what every kind of tracker is sent, and fills in the default totals. */
function checkAnnounceInputs(
  torrent: Pick<TorrentMetadata, 'infoHash' | 'length'>,
  peerId: Buffer,
  port: number,
  totals: { uploaded?: number; downloaded?: number; left?: number },
): { uploaded: number; downloaded: number; left: number } {
  if (torrent.infoHash.length !== INFO_HASH_LENGTH) {
    throw new Error(
      `Invalid "infoHash": expected ${INFO_HASH_LENGTH} bytes, got ${torrent.infoHash.length}`,
    );
  }
  if (peerId.length !== PEER_ID_LENGTH) {
    throw new Error(
      `Invalid "peerId": expected ${PEER_ID_LENGTH} bytes, got ${peerId.length}`,
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid "port": must be an integer between 1 and 65535`);
  }
  const { uploaded = 0, downloaded = 0, left = torrent.length } = totals;
  assertNonNegativeInteger(uploaded, 'uploaded');
  assertNonNegativeInteger(downloaded, 'downloaded');
  assertNonNegativeInteger(left, 'left');
  return { uploaded, downloaded, left };
}

/**
 * Builds an HTTP(S) tracker announce URL with properly percent-encoded binary
 * `info_hash` and `peer_id` parameters, preserving any existing query parameters.
 */
export function buildTrackerUrl(
  torrent: Pick<TorrentMetadata, 'announce' | 'infoHash' | 'length'>,
  peerId: Buffer,
  portOrOptions: number | BuildTrackerUrlOptions = DEFAULT_PORT,
): string {
  const options: BuildTrackerUrlOptions =
    typeof portOrOptions === 'number' ? { port: portOrOptions } : portOrOptions;

  const baseUrl = options.announceUrl ?? torrent.announce ?? '';
  if (baseUrl.trim() === '' || baseUrl !== baseUrl.trim()) {
    throw new Error(`Invalid tracker announce URL: "${baseUrl}"`);
  }
  // Validate structural URL syntax without altering query encoding via URLSearchParams.
  new URL(baseUrl);

  const port = options.port ?? DEFAULT_PORT;
  const { uploaded, downloaded, left } = checkAnnounceInputs(torrent, peerId, port, options);

  const compactValue =
    options.compact === undefined
      ? 1
      : typeof options.compact === 'boolean'
        ? options.compact
          ? 1
          : 0
        : options.compact;

  const params = [
    `info_hash=${percentEncodeBuffer(torrent.infoHash)}`,
    `peer_id=${percentEncodeBuffer(peerId)}`,
    `port=${port}`,
    `uploaded=${uploaded}`,
    `downloaded=${downloaded}`,
    `left=${left}`,
    `compact=${compactValue}`,
  ];
  if (options.numwant !== undefined) {
    assertNonNegativeInteger(options.numwant, 'numwant');
    params.push(`numwant=${options.numwant}`);
  }
  if (options.event !== undefined) {
    params.push(`event=${options.event}`);
  }
  if (options.trackerId !== undefined) {
    params.push(`trackerid=${percentEncodeBuffer(Buffer.from(options.trackerId, 'latin1'))}`);
  }
  const queryParams = params.join('&');

  const hashIndex = baseUrl.indexOf('#');
  const urlWithoutFragment =
    hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : baseUrl.slice(hashIndex);

  let separator: string;
  if (!urlWithoutFragment.includes('?')) {
    separator = '?';
  } else if (
    urlWithoutFragment.endsWith('?') ||
    urlWithoutFragment.endsWith('&')
  ) {
    separator = '';
  } else {
    separator = '&';
  }

  return `${urlWithoutFragment}${separator}${queryParams}${fragment}`;
}

// ---------------------------------------------------------------------------
// HTTP(S) tracker client (Story 6)
// ---------------------------------------------------------------------------

export const DEFAULT_TRACKER_TIMEOUT_MS = 15_000;
/**
 * Waits before each retry of a tracker that failed temporarily (HTTP 5xx/429,
 * timeout, network error): 3 attempts in total by default. Busy public
 * trackers such as torrent.ubuntu.com intermittently answer 503.
 */
export const DEFAULT_TRACKER_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
export const DEFAULT_ANNOUNCE_INTERVAL = 1800;
/**
 * Longest `interval` believed, in seconds. A larger one is useless, and past
 * 24 days it overflows `setTimeout`, which would then fire at once.
 */
export const MAX_ANNOUNCE_INTERVAL = 24 * 60 * 60;
/** Peers to ask each tracker for. */
export const DEFAULT_NUMWANT = 50;
/** Trackers announced to at the same time. */
export const MAX_CONCURRENT_ANNOUNCES = 8;
/** Generous cap: even 10k compact peers is only ~60 KB. */
export const MAX_TRACKER_RESPONSE_BYTES = 1024 * 1024;
const COMPACT_PEER_LENGTH = 6;
const COMPACT_PEER6_LENGTH = 18;

export interface PeerAddress {
  /** IPv4 dotted quad, IPv6 address (no brackets), or a host name from a dictionary peer list. */
  ip: string;
  port: number;
}

export interface TrackerResponse {
  interval: number;
  /** The tracker's `min interval` in seconds: never announce more often than this. */
  minInterval?: number;
  /** Echo back as `trackerid` on later announces. */
  trackerId?: string;
  /** A `warning message` the tracker sent alongside a successful response. */
  warning?: string;
  /** How many seeders and leechers the tracker knows of, if it says. */
  seeders?: number;
  leechers?: number;
  peers: PeerAddress[];
}

/** `ip:port`, or `[ip]:port` for IPv6: a display label and a de-duplication key. */
export function formatPeer(peer: PeerAddress): string {
  return peer.ip.includes(':') ? `[${peer.ip}]:${peer.port}` : `${peer.ip}:${peer.port}`;
}

/** Formats 16 bytes as an IPv6 address (RFC 5952: lowercase, longest zero run as `::`). */
function formatIPv6(bytes: Buffer): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(bytes.readUInt16BE(i));
  }
  let bestStart = -1;
  let bestLength = 1; // only compress runs of 2+ groups
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) {
    return hex.join(':');
  }
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

/** Rewrites an IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) to plain IPv4; other values are unchanged. */
export function normalizePeerIp(ip: string): string {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (dotted) {
    return dotted[1] as string;
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hex) {
    const hi = parseInt(hex[1] as string, 16);
    const lo = parseInt(hex[2] as string, 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return ip.toLowerCase();
}

/**
 * Whether a peer address could be a real remote peer: rejects port 0, the
 * unspecified address, broadcast, and multicast.
 */
export function isConnectablePeer(peer: PeerAddress): boolean {
  if (!Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) {
    return false;
  }
  const ip = peer.ip;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const first = Number(v4[1]);
    return first !== 0 && !(first >= 224 && first <= 239) && ip !== '255.255.255.255';
  }
  if (ip.includes(':')) {
    return ip !== '::' && !/^ff[0-9a-f]{2}:/i.test(ip);
  }
  return ip.length > 0; // a host name
}

/** Whether an address can only mean this machine. */
export function isLoopbackIp(ip: string): boolean {
  return ip.startsWith('127.') || ip === '::1' || ip.toLowerCase() === 'localhost';
}

export interface RequestPeersOptions {
  /** Per-tracker request timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional external abort signal (e.g. Ctrl+C), combined with the timeout. */
  signal?: AbortSignal;
  /** Delays before retrying a temporarily failing tracker; `[]` disables retries. */
  retryDelaysMs?: readonly number[];
}

/**
 * A tracker request failed before a usable response arrived. `retryable` is
 * true for temporary conditions worth retrying: HTTP 5xx/429, timeouts, and
 * network errors.
 */
export class TrackerRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TrackerRequestError';
  }
}

export type TrackerTorrent = Pick<
  TorrentMetadata,
  'announce' | 'announceList' | 'infoHash' | 'length'
>;

function urlProtocol(url: string): string | undefined {
  try {
    return new URL(url).protocol;
  } catch {
    return undefined;
  }
}

export interface TrackerSelection {
  /** Use `udp://` trackers. Default `true`. */
  udp?: boolean;
}

/**
 * Returns the tracker URLs to announce to, in order: `announce` first, then
 * every entry of `announce-list`, de-duplicated. Only HTTP(S) and UDP trackers
 * are supported, so others (such as `wss:`) are skipped.
 */
export function selectTrackerUrls(
  torrent: Pick<TorrentMetadata, 'announce' | 'announceList'>,
  { udp = true }: TrackerSelection = {},
): string[] {
  const protocols = ['http:', 'https:', ...(udp ? ['udp:'] : [])];
  const candidates = [...(torrent.announce === undefined ? [] : [torrent.announce]), ...(torrent.announceList ?? []).flat()];
  const urls: string[] = [];
  for (const candidate of candidates) {
    if (protocols.includes(urlProtocol(candidate) ?? '') && !urls.includes(candidate)) {
      urls.push(candidate);
    }
  }
  return urls;
}

/** The error for a torrent where `selectTrackerUrls` finds nothing. */
export function noTrackerError({ udp = true }: TrackerSelection = {}): Error {
  return new Error(udp ? 'No HTTP(S) or UDP tracker found' : 'No HTTP(S) tracker found (UDP is turned off)');
}

/**
 * Decodes a compact peer list: every 6 bytes is a 4-byte IPv4 address followed
 * by a 2-byte big-endian port.
 */
export function parseCompactPeers(peers: Buffer): PeerAddress[] {
  if (peers.length % COMPACT_PEER_LENGTH !== 0) {
    throw new Error(
      `Invalid compact "peers": byte length ${peers.length} is not a multiple of ${COMPACT_PEER_LENGTH}`,
    );
  }
  const result: PeerAddress[] = [];
  for (let offset = 0; offset < peers.length; offset += COMPACT_PEER_LENGTH) {
    const ip = `${peers[offset]}.${peers[offset + 1]}.${peers[offset + 2]}.${peers[offset + 3]}`;
    const port = peers.readUInt16BE(offset + 4);
    result.push({ ip, port });
  }
  return result;
}

/**
 * Decodes a compact IPv6 peer list (`peers6`): every 18 bytes is a 16-byte
 * address followed by a 2-byte big-endian port. IPv4-mapped addresses come
 * back as plain IPv4.
 */
export function parseCompactPeers6(peers: Buffer): PeerAddress[] {
  if (peers.length % COMPACT_PEER6_LENGTH !== 0) {
    throw new Error(
      `Invalid compact "peers6": byte length ${peers.length} is not a multiple of ${COMPACT_PEER6_LENGTH}`,
    );
  }
  const result: PeerAddress[] = [];
  for (let offset = 0; offset < peers.length; offset += COMPACT_PEER6_LENGTH) {
    const ip = normalizePeerIp(formatIPv6(peers.subarray(offset, offset + 16)));
    result.push({ ip, port: peers.readUInt16BE(offset + 16) });
  }
  return result;
}

function parseDictionaryPeers(peers: unknown[]): PeerAddress[] {
  return peers.map((entry, idx) => {
    const dict = asDict(entry, `peers[${idx}]`);
    if (dict['ip'] === undefined || dict['port'] === undefined) {
      throw new Error(`Invalid "peers[${idx}]": missing "ip" or "port"`);
    }
    const ip = asString(dict['ip'], `peers[${idx}].ip`);
    const port = asNumber(dict['port'], `peers[${idx}].port`);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid "peers[${idx}].port": ${port}`);
    }
    return { ip: normalizePeerIp(ip), port };
  });
}

/** Thrown when a tracker responds with a Bencoded `failure reason`. */
export class TrackerFailureError extends Error {
  constructor(readonly reason: string) {
    super(`Tracker returned failure: ${reason}`);
    this.name = 'TrackerFailureError';
  }
}

/** Drops unconnectable entries (port 0, multicast, ...) and duplicates. */
function usablePeers(peers: PeerAddress[]): PeerAddress[] {
  return mergePeers([peers.filter(isConnectablePeer)]);
}

/**
 * Parses a Bencoded tracker announce response body.
 */
export function parseTrackerResponse(body: Buffer): TrackerResponse {
  let decoded: unknown;
  try {
    decoded = decode(body);
  } catch (err) {
    throw new Error(`Malformed tracker response: ${errorMessage(err)}`);
  }
  const response = asDict(decoded, 'tracker response');

  if (response['failure reason'] !== undefined) {
    throw new TrackerFailureError(asString(response['failure reason'], 'failure reason'));
  }

  let interval = DEFAULT_ANNOUNCE_INTERVAL;
  if (response['interval'] !== undefined) {
    interval = asNumber(response['interval'], 'interval');
    if (!Number.isInteger(interval) || interval <= 0) {
      throw new Error(`Invalid "interval": must be a positive integer`);
    }
    interval = Math.min(interval, MAX_ANNOUNCE_INTERVAL);
  }

  const rawPeers = response['peers'];
  const rawPeers6 = response['peers6'];
  if (rawPeers === undefined && rawPeers6 === undefined) {
    throw new Error('Missing required field "peers" in tracker response');
  }
  const parsed: PeerAddress[] = [];
  if (rawPeers !== undefined) {
    parsed.push(
      ...(Buffer.isBuffer(rawPeers) ? parseCompactPeers(rawPeers) : parseDictionaryPeers(asList(rawPeers, 'peers'))),
    );
  }
  if (rawPeers6 !== undefined) {
    parsed.push(...parseCompactPeers6(asBuffer(rawPeers6, 'peers6')));
  }

  const result: TrackerResponse = { interval, peers: usablePeers(parsed) };
  // Optional fields are informational: ignore malformed values rather than reject the peers.
  const minInterval = response['min interval'];
  if (typeof minInterval === 'number' && Number.isInteger(minInterval) && minInterval > 0) {
    result.minInterval = Math.min(minInterval, MAX_ANNOUNCE_INTERVAL);
  }
  if (Buffer.isBuffer(response['tracker id']) && response['tracker id'].length > 0) {
    result.trackerId = response['tracker id'].toString('latin1');
  }
  if (Buffer.isBuffer(response['warning message'])) {
    result.warning = response['warning message'].toString('utf8');
  }
  for (const [key, field] of [['complete', 'seeders'], ['incomplete', 'leechers']] as const) {
    const count = response[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      result[field] = count;
    }
  }
  return result;
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  cause?: unknown;
}

// Duck-typed rather than `instanceof Error`: fetch's DOMException (timeouts)
// and errors from other realms (e.g. Jest's VM sandbox) fail instanceof checks.
function errorMessage(err: unknown): string {
  if (typeof err !== 'object' || err === null) {
    return String(err);
  }
  const { name, message, cause } = err as ErrorLike;
  if (name === 'TimeoutError') {
    return 'request timed out';
  }
  const text = typeof message === 'string' ? message : String(err);
  const causeMessage =
    typeof cause === 'object' && cause !== null ? (cause as ErrorLike).message : undefined;
  return typeof causeMessage === 'string' ? `${text} (${causeMessage})` : text;
}

async function announceToHttpTracker(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<TrackerResponse> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let res: Response;
  let body: Buffer;
  try {
    res = await fetch(url, { signal: combined });
    body = await readBodyLimited(res, MAX_TRACKER_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof TrackerRequestError) {
      throw err;
    }
    // Connection refused/reset, DNS failure, or timeout: possibly temporary.
    throw new TrackerRequestError(errorMessage(err), true);
  }

  if (res.status < 200 || res.status >= 300) {
    // Many trackers send a Bencoded `failure reason` alongside a 4xx status.
    let detail = '';
    try {
      parseTrackerResponse(body);
    } catch (err) {
      if (err instanceof TrackerFailureError) {
        detail = `: ${err.reason}`;
      }
    }
    const status = `${res.status} ${res.statusText}`.trimEnd();
    const retryable = res.status >= 500 || res.status === 429;
    throw new TrackerRequestError(`Tracker responded with HTTP ${status}${detail}`, retryable, res.status);
  }
  return parseTrackerResponse(body);
}

/**
 * Reads a response body, aborting once it exceeds `maxBytes` so a misbehaving
 * tracker cannot exhaust memory.
 */
async function readBodyLimited(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) {
    return Buffer.alloc(0);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new TrackerRequestError(`Tracker response exceeds ${maxBytes} bytes`, false);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

async function announceToUdpTracker(
  url: string,
  request: Parameters<typeof udpAnnounce>[1],
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<TrackerResponse> {
  try {
    const { interval, seeders, leechers, peers, ipv6 } = await udpAnnounce(url, request, { timeoutMs, ...(signal && { signal }) });
    return {
      interval: Math.min(interval || DEFAULT_ANNOUNCE_INTERVAL, MAX_ANNOUNCE_INTERVAL),
      seeders,
      leechers,
      peers: usablePeers(ipv6 ? parseCompactPeers6(peers) : parseCompactPeers(peers)),
    };
  } catch (err) {
    if (err instanceof UdpTrackerFailure) {
      throw new TrackerFailureError(err.reason);
    }
    // After a timeout, the request has already been sent several times.
    const retryable = !(err instanceof UdpTrackerTimeoutError || err instanceof UdpTrackerUrlError);
    throw new TrackerRequestError(errorMessage(err), retryable);
  }
}

export interface AnnounceOptions extends RequestPeersOptions {
  uploaded?: number;
  downloaded?: number;
  left?: number;
  event?: AnnounceEvent;
  /** Default `DEFAULT_NUMWANT`. */
  numwant?: number;
  trackerId?: string;
}

/**
 * Announces to one HTTP(S) or UDP tracker URL. A temporary failure (HTTP 5xx/429, timeout,
 * network error) is retried after each of `retryDelaysMs`; permanent failures
 * (a `failure reason`, other 4xx, malformed responses) throw straight away.
 * The error message says how many attempts were made.
 */
export async function announce(
  torrent: Pick<TorrentMetadata, 'infoHash' | 'length'>,
  peerId: Buffer,
  trackerUrl: string,
  port: number = DEFAULT_PORT,
  options: AnnounceOptions = {},
): Promise<TrackerResponse> {
  // Invalid inputs throw immediately.
  const params = {
    port,
    numwant: options.numwant ?? DEFAULT_NUMWANT,
    ...checkAnnounceInputs(torrent, peerId, port, options),
    ...(options.event !== undefined && { event: options.event }),
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRACKER_TIMEOUT_MS;
  let send: () => Promise<TrackerResponse>;
  if (urlProtocol(trackerUrl) === 'udp:') {
    const request = { ...params, infoHash: torrent.infoHash, peerId };
    send = () => announceToUdpTracker(trackerUrl, request, timeoutMs, options.signal);
  } else {
    const url = buildTrackerUrl({ ...torrent, announce: trackerUrl }, peerId, {
      ...params,
      ...(options.trackerId !== undefined && { trackerId: options.trackerId }),
    });
    send = () => announceToHttpTracker(url, timeoutMs, options.signal);
  }
  const retryDelays = options.retryDelaysMs ?? DEFAULT_TRACKER_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (err) {
      if (options.signal?.aborted) {
        throw new Error('Tracker request aborted');
      }
      const delay = retryDelays[attempt];
      const retryable = err instanceof TrackerRequestError && err.retryable;
      if (!retryable || delay === undefined) {
        const attempts = attempt > 0 ? ` (after ${attempt + 1} attempts)` : '';
        throw new Error(`${errorMessage(err)}${attempts}`);
      }
      try {
        await sleep(delay, undefined, options.signal ? { signal: options.signal } : {});
      } catch {
        throw new Error('Tracker request aborted');
      }
    }
  }
}

/** Runs `fn` over `items` with at most `limit` running at once, keeping result order. */
export async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/** The outcome of announcing to one tracker. */
export type TrackerResult = { url: string; response: TrackerResponse } | { url: string; error: string };

/**
 * Announces to every tracker the torrent lists (`selectTrackerUrls`),
 * up to `MAX_CONCURRENT_ANNOUNCES` at once, and returns each one's outcome
 * in that order. Throws only if the torrent has no tracker we support.
 */
export async function announceToAll(
  torrent: TrackerTorrent,
  peerId: Buffer,
  port: number = DEFAULT_PORT,
  options: AnnounceOptions = {},
): Promise<TrackerResult[]> {
  const trackerUrls = selectTrackerUrls(torrent);
  if (trackerUrls.length === 0) {
    throw noTrackerError();
  }
  return mapWithLimit(trackerUrls, MAX_CONCURRENT_ANNOUNCES, async (url): Promise<TrackerResult> => {
    try {
      return { url, response: await announce(torrent, peerId, url, port, options) };
    } catch (err) {
      return { url, error: errorMessage(err) };
    }
  });
}

/** Merges peers from several responses, de-duplicated, in response order. */
export function mergePeers(lists: readonly PeerAddress[][]): PeerAddress[] {
  const seen = new Set<string>();
  const merged: PeerAddress[] = [];
  for (const peer of lists.flat()) {
    const key = formatPeer(peer);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(peer);
    }
  }
  return merged;
}

/** Combines per-tracker failures into the error thrown when every tracker failed. */
export function allTrackersFailedError(results: readonly TrackerResult[]): Error {
  const lines = results.map((r) => ('error' in r ? `${r.url}: ${r.error}` : `${r.url}: ok`));
  return new Error(`All trackers failed:\n  ${lines.join('\n  ')}`);
}

/**
 * Announces to every tracker and returns their peers merged and
 * de-duplicated, with the shortest `interval`. Succeeds if at least one
 * tracker answers; throws with every tracker's error if all fail (or if the
 * torrent has no tracker we support).
 */
export async function requestPeers(
  torrent: TrackerTorrent,
  peerId: Buffer,
  port: number = DEFAULT_PORT,
  options: AnnounceOptions = {},
): Promise<TrackerResponse> {
  const results = await announceToAll(torrent, peerId, port, options);
  if (options.signal?.aborted) {
    throw new Error('Tracker request aborted');
  }
  const responses = results.flatMap((r) => ('response' in r ? [r.response] : []));
  if (responses.length === 0) {
    throw allTrackersFailedError(results);
  }
  return {
    interval: Math.min(...responses.map((r) => r.interval)),
    peers: mergePeers(responses.map((r) => r.peers)),
  };
}
