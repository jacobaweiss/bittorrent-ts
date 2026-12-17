import * as crypto from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import { asDict, asList, asNumber, asString, decode } from './bencode';
import { TorrentMetadata } from './torrent';

export const PEER_ID_LENGTH = 20;
export const INFO_HASH_LENGTH = 20;
export const DEFAULT_PEER_ID_PREFIX = '-BT0001-';
export const DEFAULT_PORT = 6881;

export interface BuildTrackerUrlOptions {
  port?: number;
  uploaded?: number;
  downloaded?: number;
  left?: number;
  compact?: boolean | 0 | 1;
  announceUrl?: string;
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

  const baseUrl = options.announceUrl ?? torrent.announce;
  if (baseUrl.trim() === '' || baseUrl !== baseUrl.trim()) {
    throw new Error(`Invalid tracker announce URL: "${baseUrl}"`);
  }
  // Validate structural URL syntax without altering query encoding via URLSearchParams.
  new URL(baseUrl);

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

  const port = options.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid "port": must be an integer between 1 and 65535`);
  }

  const uploaded = options.uploaded ?? 0;
  const downloaded = options.downloaded ?? 0;
  const left = options.left ?? torrent.length;
  assertNonNegativeInteger(uploaded, 'uploaded');
  assertNonNegativeInteger(downloaded, 'downloaded');
  assertNonNegativeInteger(left, 'left');

  const compactValue =
    options.compact === undefined
      ? 1
      : typeof options.compact === 'boolean'
        ? options.compact
          ? 1
          : 0
        : options.compact;

  const queryParams = [
    `info_hash=${percentEncodeBuffer(torrent.infoHash)}`,
    `peer_id=${percentEncodeBuffer(peerId)}`,
    `port=${port}`,
    `uploaded=${uploaded}`,
    `downloaded=${downloaded}`,
    `left=${left}`,
    `compact=${compactValue}`,
  ].join('&');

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
/** Generous cap: even 10k compact peers is only ~60 KB. */
export const MAX_TRACKER_RESPONSE_BYTES = 1024 * 1024;
const COMPACT_PEER_LENGTH = 6;

export interface PeerAddress {
  ip: string;
  port: number;
}

export interface TrackerResponse {
  interval: number;
  peers: PeerAddress[];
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

function isHttpTrackerUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Returns the HTTP(S) tracker URLs to try, in order: `announce` first (if it is
 * HTTP(S)), then every HTTP(S) entry of `announce-list`, de-duplicated. UDP and
 * other schemes are skipped because only HTTP(S) trackers are supported.
 */
export function selectTrackerUrls(
  torrent: Pick<TorrentMetadata, 'announce' | 'announceList'>,
): string[] {
  const candidates = [torrent.announce, ...(torrent.announceList ?? []).flat()];
  const urls: string[] = [];
  for (const candidate of candidates) {
    if (isHttpTrackerUrl(candidate) && !urls.includes(candidate)) {
      urls.push(candidate);
    }
  }
  return urls;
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
    return { ip, port };
  });
}

/** Thrown when a tracker responds with a Bencoded `failure reason`. */
export class TrackerFailureError extends Error {
  constructor(readonly reason: string) {
    super(`Tracker returned failure: ${reason}`);
    this.name = 'TrackerFailureError';
  }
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
  }

  const rawPeers = response['peers'];
  if (rawPeers === undefined) {
    throw new Error('Missing required field "peers" in tracker response');
  }
  const parsed = Buffer.isBuffer(rawPeers)
    ? parseCompactPeers(rawPeers)
    : parseDictionaryPeers(asList(rawPeers, 'peers'));

  // Drop unconnectable entries (port 0) and duplicates.
  const seen = new Set<string>();
  const peers = parsed.filter((peer) => {
    const key = `${peer.ip}:${peer.port}`;
    if (peer.port === 0 || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  return { interval, peers };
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

async function announceToTracker(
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

/**
 * Announces to the torrent's HTTP(S) tracker(s) and returns the peer list.
 * Trackers are tried in the order given by `selectTrackerUrls`; the first
 * successful response wins. A tracker that fails temporarily (HTTP 5xx/429,
 * timeout, network error) is retried after each of `retryDelaysMs`; permanent
 * failures (a `failure reason`, other 4xx, malformed responses) move straight
 * on to the next tracker. Throws if no HTTP(S) tracker exists or all fail.
 */
export async function requestPeers(
  torrent: TrackerTorrent,
  peerId: Buffer,
  port: number = DEFAULT_PORT,
  options: RequestPeersOptions = {},
): Promise<TrackerResponse> {
  const trackerUrls = selectTrackerUrls(torrent);
  if (trackerUrls.length === 0) {
    throw new Error('No HTTP(S) tracker found (UDP trackers are not supported)');
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TRACKER_TIMEOUT_MS;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_TRACKER_RETRY_DELAYS_MS;
  const failures: string[] = [];

  for (const trackerUrl of trackerUrls) {
    // Validates infoHash/peerId/port; invalid inputs throw immediately.
    const url = buildTrackerUrl(torrent, peerId, { port, announceUrl: trackerUrl });
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await announceToTracker(url, timeoutMs, options.signal);
      } catch (err) {
        if (options.signal?.aborted) {
          throw new Error('Tracker request aborted');
        }
        const delay = retryDelays[attempt];
        const retryable = err instanceof TrackerRequestError && err.retryable;
        if (!retryable || delay === undefined) {
          const attempts = attempt > 0 ? ` (after ${attempt + 1} attempts)` : '';
          failures.push(`${trackerUrl}: ${errorMessage(err)}${attempts}`);
          break;
        }
        try {
          await sleep(delay, undefined, options.signal ? { signal: options.signal } : {});
        } catch {
          throw new Error('Tracker request aborted');
        }
      }
    }
  }

  throw new Error(`All trackers failed:\n  ${failures.join('\n  ')}`);
}
