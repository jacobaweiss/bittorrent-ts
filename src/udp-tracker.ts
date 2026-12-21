import * as crypto from 'crypto';
import * as dgram from 'dgram';
import { Resolver } from 'dns/promises';
import { isIP } from 'net';

/**
 * The UDP tracker protocol (BEP 15). An announce takes two round trips: a
 * `connect`, whose connection id proves we own our address, and the
 * `announce` itself. `announce()` in `tracker.ts` calls this for `udp://` URLs.
 */

/** Identifies the protocol in a connect request. */
const PROTOCOL_ID = 0x41727101980n;
const enum Action {
  Connect = 0,
  Announce = 1,
  Error = 3,
}
const EVENT_CODES = { none: 0, completed: 1, started: 2, stopped: 3 } as const;

/** A client may use a connection id for this long after receiving it. */
export const CONNECTION_ID_LIFETIME_MS = 60_000;
/** BEP 15 waits `15 * 2^n` seconds for an answer before sending again. */
const RETRANSMIT_MS = 15_000;
const MAX_RETRANSMIT_EXPONENT = 8;
/**
 * BEP 15's first wait alone is as long as our whole request timeout, so one
 * lost packet would fail the announce. The wait is shortened to this fraction
 * of the timeout, which fits three sends (after 0, 1, and 3 waits).
 */
const TIMEOUT_FRACTION = 1 / 7;

/** Sent with every announce, so a tracker can recognize us if our address changes. */
const CLIENT_KEY = crypto.randomBytes(4);

export interface UdpAnnounceRequest {
  infoHash: Buffer;
  peerId: Buffer;
  port: number;
  uploaded: number;
  downloaded: number;
  left: number;
  numwant: number;
  event?: 'started' | 'completed' | 'stopped';
}

export interface UdpAnnounceResponse {
  /** Seconds, exactly as sent. */
  interval: number;
  leechers: number;
  seeders: number;
  /** Compact peers: 6 bytes each, or 18 when `ipv6`. Always a whole number of them. */
  peers: Buffer;
  ipv6: boolean;
}

export interface UdpAnnounceOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Overrides `CONNECTION_ID_LIFETIME_MS`, for tests. */
  connectionLifetimeMs?: number;
}

/** The tracker answered with an error message. */
export class UdpTrackerFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'UdpTrackerFailure';
  }
}

/** The URL can't be used, so there's no point in trying again. */
export class UdpTrackerUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UdpTrackerUrlError';
  }
}

/** No answer within the timeout, in spite of sending several times. */
export class UdpTrackerTimeoutError extends Error {
  constructor() {
    super('request timed out');
    this.name = 'UdpTrackerTimeoutError';
  }
}

function parseUdpUrl(url: string): { host: string; port: number } {
  const { hostname, port } = new URL(url);
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === '' || port === '' || port === '0') {
    throw new UdpTrackerUrlError('a UDP tracker URL needs a host and a port');
  }
  return { host, port: Number(port) };
}

/**
 * Announces to a `udp://` tracker. An IPv4 address is used if the host has a
 * working one, otherwise IPv6. Rejects with one of the errors above, with the
 * socket or DNS error, or with any error once `signal` aborts. Leaves no
 * socket or timer behind.
 */
export async function udpAnnounce(
  url: string,
  request: UdpAnnounceRequest,
  options: UdpAnnounceOptions,
): Promise<UdpAnnounceResponse> {
  const { host, port } = parseUdpUrl(url);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(new Error('Tracker request aborted'));
  if (options.signal?.aborted) {
    onAbort();
  }
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new UdpTrackerTimeoutError()), options.timeoutMs);
  const { signal } = controller;
  let lastError: unknown;
  try {
    for (const family of [4, 6] as const) {
      signal.throwIfAborted();
      try {
        const ip = await resolveHost(host, family, signal);
        if (ip !== undefined) {
          return await announceTo(ip, family, port, request, options, signal);
        }
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof UdpTrackerFailure) {
          throw err;
        }
        lastError ??= err; // no such address, or the network is unreachable: try the other family
      }
    }
    throw lastError;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** Returns an address of the family, or `undefined` if `host` is an address of the other one. */
async function resolveHost(host: string, family: 4 | 6, signal: AbortSignal): Promise<string | undefined> {
  const literal = isIP(host);
  if (literal !== 0) {
    return literal === family ? host : undefined;
  }
  if (host.toLowerCase() === 'localhost') {
    return family === 4 ? '127.0.0.1' : '::1';
  }
  // Not dns.lookup(), which can't be cancelled and would hold up Ctrl+C.
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  const cancel = (): void => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return (family === 4 ? await resolver.resolve4(host) : await resolver.resolve6(host))[0];
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function announceTo(
  ip: string,
  family: 4 | 6,
  port: number,
  request: UdpAnnounceRequest,
  options: UdpAnnounceOptions,
  signal: AbortSignal,
): Promise<UdpAnnounceResponse> {
  const exchange = await Exchange.open(ip, family, port, options.timeoutMs, signal);
  const lifetimeMs = options.connectionLifetimeMs ?? CONNECTION_ID_LIFETIME_MS;
  try {
    for (;;) {
      const connectionId = await exchange.send(Action.Connect, encodeConnect(), (body) =>
        body.length >= 8 ? Buffer.from(body.subarray(0, 8)) : undefined,
      );
      const response = await exchange.send(
        Action.Announce,
        encodeAnnounce(connectionId as Buffer, request),
        (body) => parseAnnounceBody(body, family === 6),
        Date.now() + lifetimeMs,
      );
      if (response) {
        return response;
      }
      // The connection id expired before an answer came: get a new one.
    }
  } finally {
    await exchange.close();
  }
}

/** Both requests have their transaction id here. `Exchange.send` fills it in. */
const TRANSACTION_AT = 12;

function encodeConnect(): Buffer {
  const packet = Buffer.alloc(16);
  packet.writeBigUInt64BE(PROTOCOL_ID, 0);
  packet.writeUInt32BE(Action.Connect, 8);
  return packet;
}

function encodeAnnounce(connectionId: Buffer, request: UdpAnnounceRequest): Buffer {
  const packet = Buffer.alloc(98);
  connectionId.copy(packet, 0);
  packet.writeUInt32BE(Action.Announce, 8);
  request.infoHash.copy(packet, 16);
  request.peerId.copy(packet, 36);
  packet.writeBigUInt64BE(BigInt(request.downloaded), 56);
  packet.writeBigUInt64BE(BigInt(request.left), 64);
  packet.writeBigUInt64BE(BigInt(request.uploaded), 72);
  packet.writeUInt32BE(EVENT_CODES[request.event ?? 'none'], 80);
  // 84-87: our IP address, 0 for the one the packet comes from.
  CLIENT_KEY.copy(packet, 88);
  packet.writeInt32BE(request.numwant, 92);
  packet.writeUInt16BE(request.port, 96);
  return packet;
}

/** `undefined` for a body that is cut short, which is then ignored like a lost packet. */
function parseAnnounceBody(body: Buffer, ipv6: boolean): UdpAnnounceResponse | undefined {
  // interval, leechers, seeders, then the peers
  if (body.length < 12 || (body.length - 12) % (ipv6 ? 18 : 6) !== 0) {
    return undefined;
  }
  return {
    interval: body.readUInt32BE(0),
    leechers: body.readUInt32BE(4),
    seeders: body.readUInt32BE(8),
    peers: Buffer.from(body.subarray(12)),
    ipv6,
  };
}

/** Requests and answers over one UDP socket that only talks to the tracker. */
class Exchange {
  /** BEP 15's `n`: grows with every send that goes unanswered. */
  private unanswered = 0;

  private constructor(
    private readonly socket: dgram.Socket,
    private readonly timeoutMs: number,
    private readonly signal: AbortSignal,
  ) {}

  static async open(ip: string, family: 4 | 6, port: number, timeoutMs: number, signal: AbortSignal): Promise<Exchange> {
    const socket = dgram.createSocket(family === 4 ? 'udp4' : 'udp6');
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        // Connected, so the OS drops packets from anyone else and reports a closed port.
        socket.connect(port, ip, () => {
          socket.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      await closeSocket(socket);
      throw err;
    }
    socket.on('error', () => undefined); // `send()` listens for errors itself while it waits
    return new Exchange(socket, timeoutMs, signal);
  }

  close(): Promise<void> {
    return closeSocket(this.socket);
  }

  /**
   * Sends a request, again and again at growing intervals, until `parse`
   * accepts an answer to it. Packets that are malformed or answer something
   * else are ignored. Resolves with `undefined` once `expiresAt` has passed.
   */
  async send<T>(
    action: Action,
    packet: Buffer,
    parse: (body: Buffer) => T | undefined,
    expiresAt = Infinity,
  ): Promise<T | undefined> {
    this.signal.throwIfAborted();
    const transaction = crypto.randomBytes(4);
    transaction.copy(packet, TRANSACTION_AT);
    let timer: NodeJS.Timeout | undefined;
    let cleanup = (): void => undefined;
    try {
      return await new Promise<T | undefined>((resolve, reject) => {
        const onAbort = (): void => reject(this.signal.reason as Error);
        const onMessage = (message: Buffer): void => {
          if (message.length < 8 || !message.subarray(4, 8).equals(transaction)) {
            return;
          }
          const answered = message.readUInt32BE(0);
          if (answered === Action.Error) {
            reject(new UdpTrackerFailure(message.toString('utf8', 8).replace(/\0+$/, '')));
          } else if (answered === action) {
            const result = parse(message.subarray(8));
            if (result !== undefined) {
              this.unanswered = 0;
              resolve(result);
            }
          }
        };
        cleanup = () => {
          this.socket.off('message', onMessage);
          this.socket.off('error', reject);
          this.signal.removeEventListener('abort', onAbort);
        };
        this.socket.on('message', onMessage);
        this.socket.on('error', reject);
        this.signal.addEventListener('abort', onAbort, { once: true });

        const transmit = (): void => {
          const remaining = expiresAt - Date.now();
          if (remaining <= 0) {
            resolve(undefined);
            return;
          }
          this.socket.send(packet, (err) => err && reject(err));
          const base = Math.min(RETRANSMIT_MS, this.timeoutMs * TIMEOUT_FRACTION);
          const wait = base * 2 ** Math.min(this.unanswered, MAX_RETRANSMIT_EXPONENT);
          this.unanswered += 1;
          timer = setTimeout(transmit, Math.min(wait, remaining));
        };
        transmit();
      });
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  }
}

function closeSocket(socket: dgram.Socket): Promise<void> {
  return new Promise((resolve) => socket.close(() => resolve()));
}
