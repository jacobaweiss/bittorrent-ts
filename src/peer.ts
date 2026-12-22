import * as net from 'net';
import { Bitfield } from './bitfield';
import {
  DEFAULT_MAX_MESSAGE_SIZE,
  formatCancel,
  formatExtended,
  formatHave,
  formatPiece,
  formatRequest,
  FramedMessage,
  Message,
  MessageFramer,
  MessageId,
  parseHave,
  serializeKeepAlive,
  serializeMessage,
} from './message';
import { formatPeer, INFO_HASH_LENGTH, normalizePeerIp, PEER_ID_LENGTH, PeerAddress } from './tracker';
import { toError } from './errors';

export const PROTOCOL_STRING = 'BitTorrent protocol';
export const HANDSHAKE_LENGTH = 49 + PROTOCOL_STRING.length; // 68
const RESERVED_LENGTH = 8;
/** Extension protocol support (BEP 10) is this bit of this reserved byte. */
const EXTENSION_BYTE = 5;
const EXTENSION_BIT = 0x10;

export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Send a keep-alive after sending nothing for this long; peers commonly drop us after 2 minutes. */
export const DEFAULT_KEEP_ALIVE_MS = 90_000;
/** Drop a peer that has sent nothing at all, not even a keep-alive, for this long. */
export const DEFAULT_SILENCE_TIMEOUT_MS = 180_000;

/**
 * Pause reading from the socket once this many messages are queued unread, so
 * a fast peer cannot make us buffer without bound. Reading resumes as the
 * queue drains.
 */
const READ_QUEUE_HIGH_WATER = 64;

export interface Handshake {
  reserved: Buffer;
  infoHash: Buffer;
  peerId: Buffer;
}

/** Reserved bytes for a client that supports the extension protocol. */
export function extensionReserved(): Buffer {
  const reserved = Buffer.alloc(RESERVED_LENGTH);
  reserved[EXTENSION_BYTE] = EXTENSION_BIT;
  return reserved;
}

/**
 * Serializes the 68-byte handshake:
 * `<pstrlen=19><"BitTorrent protocol"><8 reserved bytes, zero by default><info_hash><peer_id>`.
 */
export function serializeHandshake(
  infoHash: Buffer,
  peerId: Buffer,
  reserved: Buffer = Buffer.alloc(RESERVED_LENGTH),
): Buffer {
  if (infoHash.length !== INFO_HASH_LENGTH) {
    throw new Error(`Invalid "infoHash": expected ${INFO_HASH_LENGTH} bytes, got ${infoHash.length}`);
  }
  if (peerId.length !== PEER_ID_LENGTH) {
    throw new Error(`Invalid "peerId": expected ${PEER_ID_LENGTH} bytes, got ${peerId.length}`);
  }
  const buf = Buffer.alloc(HANDSHAKE_LENGTH);
  let offset = buf.writeUInt8(PROTOCOL_STRING.length, 0);
  offset += buf.write(PROTOCOL_STRING, offset, 'ascii');
  offset += reserved.copy(buf, offset, 0, RESERVED_LENGTH);
  offset += infoHash.copy(buf, offset);
  peerId.copy(buf, offset);
  return buf;
}

/** Parses and validates a 68-byte handshake. */
export function parseHandshake(buf: Buffer): Handshake {
  if (buf.length !== HANDSHAKE_LENGTH) {
    throw new Error(`Invalid handshake: expected ${HANDSHAKE_LENGTH} bytes, got ${buf.length}`);
  }
  const pstrlen = buf.readUInt8(0);
  if (pstrlen !== PROTOCOL_STRING.length) {
    throw new Error(`Invalid handshake: protocol string length ${pstrlen}, expected ${PROTOCOL_STRING.length}`);
  }
  const pstrEnd = 1 + pstrlen;
  const pstr = buf.toString('latin1', 1, pstrEnd);
  if (pstr !== PROTOCOL_STRING) {
    throw new Error(`Invalid handshake: unexpected protocol string ${JSON.stringify(pstr)}`);
  }
  const infoHashStart = pstrEnd + RESERVED_LENGTH;
  const peerIdStart = infoHashStart + INFO_HASH_LENGTH;
  return {
    reserved: Buffer.from(buf.subarray(pstrEnd, infoHashStart)),
    infoHash: Buffer.from(buf.subarray(infoHashStart, peerIdStart)),
    peerId: Buffer.from(buf.subarray(peerIdStart)),
  };
}

/** We reached our own client (e.g. through an address a tracker or peer gave us). */
export class SelfConnectionError extends Error {
  constructor(label: string) {
    super(`${label} is this client`);
    this.name = 'SelfConnectionError';
  }
}

/** Options shared by outgoing (`connect`) and incoming (`accept`) connections. */
export interface PeerSessionOptions {
  infoHash: Buffer;
  peerId: Buffer;
  /**
   * Number of pieces in the torrent, used to size and validate bitfields.
   * Unknown while fetching a magnet link's metadata: `Bitfield` and `Have`
   * messages are then left unchecked, and `bitfield` stays empty.
   */
  numPieces?: number;
  /** Time allowed after the TCP connection opens for the peer's handshake to arrive. */
  handshakeTimeoutMs?: number;
  maxMessageSize?: number;
  keepAliveMs?: number;
  silenceTimeoutMs?: number;
  /** Aborting closes the connection (or fails `connect` if still pending). */
  signal?: AbortSignal;
}

export interface PeerConnectionOptions extends PeerSessionOptions {
  host: string;
  port: number;
  connectTimeoutMs?: number;
}

/**
 * For a connection a peer opened to us: the torrent its handshake asks for,
 * by info hash, or `undefined` to hang up without answering.
 */
export type TorrentLookup = (infoHash: Buffer) => PeerSessionOptions | undefined;

export interface AcceptOptions {
  lookup: TorrentLookup;
  /** Time allowed for the peer's handshake to arrive. */
  handshakeTimeoutMs?: number;
  /** Aborting ends the handshake. Once it's done, the torrent's own `signal` closes the connection. */
  signal?: AbortSignal;
}

/** Our side of a handshake for one torrent, worked out (and its options checked) before we send it. */
interface PreparedHandshake {
  handshake: Buffer;
  framer: MessageFramer;
}

function prepare(options: PeerSessionOptions): PreparedHandshake {
  const handshake = serializeHandshake(options.infoHash, options.peerId, extensionReserved());
  Bitfield.createEmpty(options.numPieces ?? 0);
  return { handshake, framer: new MessageFramer(options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE) };
}

interface ReadWaiter {
  resolve: (msg: FramedMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

/**
 * A handshaken TCP session with one peer.
 *
 * Incoming messages are framed, applied to the peer state (`choked`,
 * `bitfield`) as they arrive, and then queued for `readMessage()`. Protocol
 * violations (bad framing, invalid `Bitfield`, out-of-range `Have`) close the
 * connection, as does a peer that stays silent for `silenceTimeoutMs`. A
 * keep-alive is sent whenever we have sent nothing for `keepAliveMs`.
 * Messages received before a close stay readable; after that,
 * `readMessage()` rejects with the reason the connection closed.
 */
export class PeerConnection {
  /** Whether the peer is choking us. Starts `true`. */
  choked = true;
  /** Whether we have told the peer we are interested. Starts `false`. */
  interested = false;
  /** Pieces the peer has, from its `Bitfield` and `Have` messages. */
  bitfield: Bitfield;

  private readonly queue: FramedMessage[] = [];
  private readonly waiters: ReadWaiter[] = [];
  private closeReason: Error | undefined;
  private socketClosed = false;
  private corked = false;
  private readonly keepAliveTimer: NodeJS.Timeout;
  private readonly silenceTimer: NodeJS.Timeout;
  private readonly socketClosedPromise: Promise<void>;
  private readonly onAbort = (): void => this.fail(new Error('Peer connection aborted'));

  readonly numPieces: number | undefined;
  /** The 20-byte peer id the remote peer sent in its handshake. */
  readonly remotePeerId: Buffer;
  /** Whether the peer's handshake says it supports the extension protocol (BEP 10). */
  readonly supportsExtensions: boolean;
  private readonly signal: AbortSignal | undefined;

  private constructor(
    private readonly socket: net.Socket,
    /** The address we connected to, or the peer's source address for an incoming connection. */
    readonly address: PeerAddress,
    private readonly framer: MessageFramer,
    remote: Handshake,
    options: PeerSessionOptions,
    leftover: Buffer,
  ) {
    const { numPieces, signal } = options;
    this.numPieces = numPieces;
    this.remotePeerId = remote.peerId;
    this.supportsExtensions = ((remote.reserved[EXTENSION_BYTE] as number) & EXTENSION_BIT) !== 0;
    this.signal = signal;
    this.bitfield = Bitfield.createEmpty(numPieces ?? 0);
    this.socketClosedPromise = new Promise((resolve) => {
      socket.once('close', () => {
        this.socketClosed = true;
        this.fail(new Error('Peer closed the connection'));
        resolve();
      });
    });
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('error', (err) => this.fail(err));
    signal?.addEventListener('abort', this.onAbort, { once: true });

    const keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
    this.keepAliveTimer = setTimeout(() => {
      this.sendKeepAlive().catch(() => undefined); // a write failure closes the connection
    }, keepAliveMs);
    const silenceTimeoutMs = options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS;
    this.silenceTimer = setTimeout(() => {
      if (socket.isPaused()) {
        this.silenceTimer.refresh(); // we stopped reading, so silence says nothing about the peer
      } else {
        this.fail(new Error(`Peer sent nothing for ${silenceTimeoutMs}ms`));
      }
    }, silenceTimeoutMs);

    // Bytes that arrived in the same TCP chunk as the handshake (commonly the
    // peer's Bitfield) must not be lost.
    if (leftover.length > 0) {
      this.handleData(leftover);
    }
  }

  /** Connects, exchanges handshakes, and resolves once the peer's handshake is verified. */
  static connect(options: PeerConnectionOptions): Promise<PeerConnection> {
    const { host, port, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = options;
    return PeerConnection.establish({ ip: host, port }, options, connectTimeoutMs, () =>
      net.createConnection({ host, port }),
    );
  }

  /**
   * Completes the handshake on a connection a peer opened to us. The peer
   * speaks first, and we answer only if `lookup` knows the torrent it asks
   * for. The socket is destroyed on failure.
   */
  static accept(socket: net.Socket, options: AcceptOptions): Promise<PeerConnection> {
    const address = { ip: normalizePeerIp(socket.remoteAddress ?? 'unknown'), port: socket.remotePort ?? 0 };
    return PeerConnection.establish(address, options, undefined, () => socket);
  }

  /**
   * The handshake for both directions. `connectTimeoutMs` is set for a socket
   * that is still connecting: we then send our handshake as soon as it opens.
   */
  private static establish(
    address: PeerAddress,
    options: PeerSessionOptions | AcceptOptions,
    connectTimeoutMs: number | undefined,
    openSocket: () => net.Socket,
  ): Promise<PeerConnection> {
    const { handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS, signal } = options;
    const outgoing = connectTimeoutMs !== undefined;
    const label = formatPeer(address);
    /** The torrent a handshake is for: ours, or for an incoming connection, whichever the peer asks for. */
    const torrentFor: TorrentLookup =
      'lookup' in options ? options.lookup : (infoHash) => (infoHash.equals(options.infoHash) ? options : undefined);

    return new Promise((resolve, reject) => {
      // Validate inputs before opening a socket.
      const ours = 'lookup' in options ? undefined : prepare(options);

      if (signal?.aborted) {
        if (!outgoing) {
          openSocket().destroy();
        }
        reject(new Error(`Connection to ${label} aborted`));
        return;
      }

      const socket = openSocket();
      let received = Buffer.alloc(0);
      let settled = false;
      let connectTimer: NodeJS.Timeout | undefined;
      let handshakeTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        clearTimeout(connectTimer);
        clearTimeout(handshakeTimer);
        socket.off('connect', onOpen);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        // Swallow any late socket error so it can't surface as an uncaught exception.
        socket.on('error', () => undefined);
        socket.destroy();
        reject(err);
      };

      const onOpen = (): void => {
        clearTimeout(connectTimer);
        socket.setNoDelay(true);
        handshakeTimer = setTimeout(
          () => fail(new Error(`Handshake with ${label} timed out after ${handshakeTimeoutMs}ms`)),
          handshakeTimeoutMs,
        );
        if (ours) {
          socket.write(ours.handshake);
        }
      };
      const onData = (chunk: Buffer): void => {
        received = Buffer.concat([received, chunk]);
        // Fail fast on a wrong protocol length instead of waiting for 68 bytes.
        const pstrlen = received[0];
        if (pstrlen !== undefined && pstrlen !== PROTOCOL_STRING.length) {
          fail(new Error(`Invalid handshake from ${label}: protocol string length ${pstrlen}`));
          return;
        }
        if (received.length < HANDSHAKE_LENGTH) {
          return;
        }
        let remote: Handshake;
        try {
          remote = parseHandshake(received.subarray(0, HANDSHAKE_LENGTH));
        } catch (err) {
          fail(new Error(`${toError(err).message} (from ${label})`));
          return;
        }
        const session = torrentFor(remote.infoHash);
        if (!session) {
          fail(new Error(outgoing ? `Handshake info_hash mismatch from ${label}` : `${label} asked for a torrent that isn't running here`));
          return;
        }
        if (remote.peerId.equals(session.peerId)) {
          fail(new SelfConnectionError(label));
          return;
        }
        let prepared: PreparedHandshake;
        try {
          prepared = ours ?? prepare(session);
        } catch (err) {
          fail(toError(err));
          return;
        }
        settled = true;
        cleanup();
        if (!outgoing) {
          socket.write(prepared.handshake);
        }
        // Listeners are swapped synchronously, so no 'data' event is missed.
        resolve(
          new PeerConnection(socket, address, prepared.framer, remote, session, received.subarray(HANDSHAKE_LENGTH)),
        );
      };
      const onError = (err: Error): void => {
        fail(new Error(`Connection to ${label} failed: ${err.message}`));
      };
      const onClose = (): void => {
        fail(new Error(`Peer ${label} closed the connection during the handshake`));
      };
      const onAbort = (): void => fail(new Error(`Connection to ${label} aborted`));

      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (outgoing) {
        connectTimer = setTimeout(
          () => fail(new Error(`Connection to ${label} timed out after ${connectTimeoutMs}ms`)),
          connectTimeoutMs,
        );
        socket.on('connect', onOpen);
      } else {
        onOpen();
      }
    });
  }

  /** `true` once the connection has closed for any reason. */
  get isClosed(): boolean {
    return this.closeReason !== undefined;
  }

  /**
   * Resolves with the next message (`null` for a keep-alive). Rejects if the
   * connection closes with nothing left queued, or after `timeoutMs`. A
   * timeout does not close the connection.
   */
  readMessage(timeoutMs?: number): Promise<FramedMessage> {
    if (this.queue.length > 0) {
      const msg = this.queue.shift() as FramedMessage;
      this.maybeResume();
      return Promise.resolve(msg);
    }
    if (this.closeReason) {
      return Promise.reject(this.closeReason);
    }
    return new Promise((resolve, reject) => {
      const waiter: ReadWaiter = { resolve, reject, timer: undefined };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
          }
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for a message`));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  async sendInterested(): Promise<void> {
    this.interested = true;
    await this.write(serializeMessage(MessageId.Interested));
  }

  async sendNotInterested(): Promise<void> {
    this.interested = false;
    await this.write(serializeMessage(MessageId.NotInterested));
  }

  sendBitfield(bits: Buffer): Promise<void> {
    return this.write(serializeMessage(MessageId.Bitfield, bits));
  }

  sendChoke(): Promise<void> {
    return this.write(serializeMessage(MessageId.Choke));
  }

  sendBlock(index: number, begin: number, block: Buffer): Promise<void> {
    return this.write(formatPiece(index, begin, block));
  }

  sendUnchoke(): Promise<void> {
    return this.write(serializeMessage(MessageId.Unchoke));
  }

  sendHave(index: number): Promise<void> {
    return this.write(formatHave(index));
  }

  sendRequest(index: number, begin: number, length: number): Promise<void> {
    return this.write(formatRequest(index, begin, length));
  }

  sendCancel(index: number, begin: number, length: number): Promise<void> {
    return this.write(formatCancel(index, begin, length));
  }

  sendExtended(extendedId: number, payload: Buffer): Promise<void> {
    return this.write(formatExtended(extendedId, payload));
  }

  sendKeepAlive(): Promise<void> {
    return this.write(serializeKeepAlive());
  }

  /** Closes the connection; pending reads reject. Resolves once the socket has closed. */
  close(): Promise<void> {
    this.fail(new Error('Peer connection closed'));
    return this.socketClosed ? Promise.resolve() : this.socketClosedPromise;
  }

  private write(buf: Buffer): Promise<void> {
    if (this.closeReason) {
      return Promise.reject(this.closeReason);
    }
    this.keepAliveTimer.refresh();
    // Join everything sent in one tick (e.g. a batch of requests) into one packet.
    if (!this.corked) {
      this.corked = true;
      this.socket.cork();
      process.nextTick(() => {
        this.corked = false;
        this.socket.uncork();
      });
    }
    return new Promise((resolve, reject) => {
      this.socket.write(buf, (err) => (err ? reject(this.closeReason ?? err) : resolve()));
    });
  }

  private handleData(chunk: Buffer): void {
    if (this.closeReason) {
      return;
    }
    this.silenceTimer.refresh();
    try {
      for (const msg of this.framer.push(chunk)) {
        if (msg !== null) {
          this.applyState(msg);
        }
        this.deliver(msg);
      }
    } catch (err) {
      this.fail(toError(err));
    }
  }

  private applyState(msg: Message): void {
    switch (msg.id) {
      case MessageId.Choke:
        this.choked = true;
        break;
      case MessageId.Unchoke:
        this.choked = false;
        break;
      case MessageId.Have: {
        if (this.numPieces === undefined) {
          break;
        }
        const index = parseHave(msg);
        if (index >= this.numPieces) {
          throw new Error(`Peer sent Have for piece ${index}, but the torrent has ${this.numPieces} pieces`);
        }
        this.bitfield.setPiece(index);
        break;
      }
      case MessageId.Bitfield:
        if (this.numPieces === undefined) {
          break;
        }
        this.bitfield = Bitfield.fromPayload(msg.payload, this.numPieces);
        break;
      default:
        break;
    }
  }

  private deliver(msg: FramedMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    this.queue.push(msg);
    if (this.queue.length >= READ_QUEUE_HIGH_WATER && !this.socket.isPaused()) {
      this.socket.pause();
    }
  }

  private maybeResume(): void {
    if (!this.closeReason && this.queue.length < READ_QUEUE_HIGH_WATER && this.socket.isPaused()) {
      this.socket.resume();
    }
  }

  private fail(err: Error): void {
    if (this.closeReason) {
      return;
    }
    this.closeReason = err;
    clearTimeout(this.keepAliveTimer);
    clearTimeout(this.silenceTimer);
    this.signal?.removeEventListener('abort', this.onAbort);
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.socket.destroy();
  }
}
