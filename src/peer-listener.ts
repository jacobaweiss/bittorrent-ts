import * as net from 'net';
import { Log } from './log';
import { PeerConnection, PeerSessionOptions } from './peer';
import { errorMessage } from './errors';

/** If the port is taken, try this many ports after it. */
export const DEFAULT_PORT_ATTEMPTS = 10;
/** Incoming connections that may be in the middle of their handshake at once, for all torrents together. */
const MAX_PENDING_HANDSHAKES = 32;
/** Accepted peers kept for a torrent until `setHandler()` is called (its download hasn't started yet). */
const MAX_WAITING_PEERS = 16;

/** Settings for every incoming connection, whichever torrent it's for. */
export type ConnectionOptions = Pick<PeerSessionOptions, 'handshakeTimeoutMs' | 'maxMessageSize' | 'keepAliveMs' | 'silenceTimeoutMs'>;

export interface PeerListenerOptions extends ConnectionOptions {
  /** Preferred port; 0 lets the OS choose. */
  port: number;
  /** Address to listen on. Default: every interface, IPv4 and IPv6. */
  host?: string;
  log?: Log;
}

/** What a torrent tells the listener about itself. */
export interface TorrentListenOptions {
  infoHash: Buffer;
  peerId: Buffer;
  /** Leave out while it's unknown (a magnet link), and call `setNumPieces()` later. */
  numPieces?: number;
  /** Where to report peers for this torrent that fail their handshake. Default: the listener's log. */
  log?: Log;
}

/**
 * Accepts connections from peers on the one port we announce, for every
 * torrent. A peer names the torrent it wants in its handshake: the connection
 * goes to that torrent if it's registered, and is closed without an answer
 * otherwise (a paused, queued or unknown torrent). Torrents come and go with
 * `register()` and `ListenerRegistration.close()`, while the port stays open.
 */
export class PeerListener {
  private readonly controller = new AbortController();
  private readonly torrents = new Map<string, ListenerRegistration>();
  private pendingHandshakes = 0;
  /** The port peers reach us on from outside, once a router forwards a different one. */
  publicPort: number;

  private constructor(
    private readonly server: net.Server,
    /** The port actually bound. */
    readonly port: number,
    private readonly options: PeerListenerOptions,
  ) {
    this.publicPort = port;
    server.on('connection', (socket) => void this.accept(socket));
    server.on('error', (err) => options.log?.(`Listening for peers failed: ${err.message}`, 'warning'));
  }

  /** Binds `port`, or the next free one after it. Rejects if none can be bound. */
  static async open(options: PeerListenerOptions): Promise<PeerListener> {
    const attempts = options.port === 0 ? 0 : DEFAULT_PORT_ATTEMPTS;
    for (let port = options.port; ; port += 1) {
      try {
        const server = await listen(port, options.host);
        return new PeerListener(server, (server.address() as net.AddressInfo).port, options);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const retryable = code === 'EADDRINUSE' || code === 'EACCES';
        if (!retryable || port >= options.port + attempts || port >= 65535) {
          throw err;
        }
      }
    }
  }

  /**
   * Starts accepting peers for a torrent, until the registration is closed.
   * `undefined` if the torrent is already registered (two runs of one torrent
   * can't share its peers), or the listener is closed.
   */
  register(torrent: TorrentListenOptions): ListenerRegistration | undefined {
    const key = torrent.infoHash.toString('hex');
    if (this.controller.signal.aborted || this.torrents.has(key)) {
      return undefined;
    }
    const registration = new ListenerRegistration(this, torrent, () => {
      if (this.torrents.get(key) === registration) this.torrents.delete(key);
    });
    this.torrents.set(key, registration);
    return registration;
  }

  /** Stops listening and closes every connection this listener accepted, for every torrent. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.controller.abort();
    [...this.torrents.values()].forEach((registration) => registration.close());
    await closed;
  }

  private async accept(socket: net.Socket): Promise<void> {
    if (this.controller.signal.aborted || this.pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
      socket.on('error', () => undefined);
      socket.destroy();
      return;
    }
    this.pendingHandshakes += 1;
    let target: ListenerRegistration | undefined;
    try {
      const { handshakeTimeoutMs, maxMessageSize, keepAliveMs, silenceTimeoutMs } = this.options;
      const shared = {
        ...(maxMessageSize !== undefined && { maxMessageSize }),
        ...(keepAliveMs !== undefined && { keepAliveMs }),
        ...(silenceTimeoutMs !== undefined && { silenceTimeoutMs }),
      };
      const conn = await PeerConnection.accept(socket, {
        signal: this.controller.signal,
        ...(handshakeTimeoutMs !== undefined && { handshakeTimeoutMs }),
        lookup: (infoHash) => {
          target = this.torrents.get(infoHash.toString('hex'));
          return target && { ...shared, ...target.sessionOptions() };
        },
      });
      (target as ListenerRegistration).receive(conn);
    } catch (err) {
      if (!this.controller.signal.aborted) {
        const log = target?.log ?? this.options.log;
        log?.(`Incoming peer rejected: ${errorMessage(err)}`, 'peer-failure');
      }
    } finally {
      this.pendingHandshakes -= 1;
    }
  }
}

/**
 * One torrent's share of a `PeerListener`: the peers that asked for it. They
 * wait here until its download is ready for them.
 */
export class ListenerRegistration {
  private readonly controller = new AbortController();
  private readonly waiting: PeerConnection[] = [];
  private numPieces: number | undefined;
  private handler: ((conn: PeerConnection) => void) | undefined;

  constructor(
    private readonly listener: PeerListener,
    private readonly torrent: TorrentListenOptions,
    private readonly onClose: () => void,
  ) {
    this.numPieces = torrent.numPieces;
  }

  /** The port to tell peers about: the same for every torrent. */
  get publicPort(): number {
    return this.listener.publicPort;
  }

  get log(): Log | undefined {
    return this.torrent.log;
  }

  /** Receives every accepted peer, including any that arrived earlier. The handler owns the connection. */
  setHandler(handler: (conn: PeerConnection) => void): void {
    this.handler = handler;
    this.waiting.splice(0).filter((conn) => !conn.isClosed).forEach(handler);
  }

  /**
   * The metadata has arrived. Peers that connected before now told us which
   * pieces they have without it being recorded, so they're disconnected.
   */
  setNumPieces(numPieces: number): void {
    this.numPieces = numPieces;
    this.handler = undefined;
    this.waiting.splice(0).forEach((conn) => void conn.close());
  }

  /** Stops taking peers for this torrent, and closes every connection it took. Other torrents carry on. */
  close(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort(); // closes the connections, waiting or handed on
    this.waiting.splice(0);
    this.onClose();
  }

  /** How a handshake for this torrent is answered. For `PeerListener` only. */
  sessionOptions(): PeerSessionOptions {
    const { infoHash, peerId } = this.torrent;
    const { numPieces } = this;
    return { infoHash, peerId, ...(numPieces !== undefined && { numPieces }), signal: this.controller.signal };
  }

  /** A peer for this torrent has completed its handshake. For `PeerListener` only. */
  receive(conn: PeerConnection): void {
    if (this.controller.signal.aborted || conn.numPieces !== this.numPieces) {
      void conn.close(); // see setNumPieces()
    } else if (this.handler) {
      this.handler(conn);
    } else if (this.waiting.length < MAX_WAITING_PEERS) {
      this.waiting.push(conn);
    } else {
      void conn.close();
    }
  }
}

function listen(port: number, host: string | undefined): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port, ...(host !== undefined && { host }) }, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
