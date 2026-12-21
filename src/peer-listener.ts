import * as net from 'net';
import { Log } from './log';
import { PeerConnection, PeerSessionOptions } from './peer';
import { errorMessage } from './errors';

/** If the port is taken, try this many ports after it. */
export const DEFAULT_PORT_ATTEMPTS = 10;
/** Incoming connections that may be in the middle of their handshake at once. */
const MAX_PENDING_HANDSHAKES = 32;
/** Accepted peers kept until `setHandler()` is called (the download hasn't started yet). */
const MAX_WAITING_PEERS = 16;

export interface PeerListenerOptions extends Omit<PeerSessionOptions, 'signal' | 'numPieces'> {
  /** Leave out while it's unknown (a magnet link), and call `setNumPieces()` later. */
  numPieces?: number;
  /** Preferred port; 0 lets the OS choose. */
  port: number;
  /** Address to listen on. Default: every interface, IPv4 and IPv6. */
  host?: string;
  log?: Log;
}

/**
 * Accepts connections from peers on the port we announce. Each one must
 * complete a handshake for our torrent before it's passed to the handler.
 */
export class PeerListener {
  private readonly controller = new AbortController();
  private readonly waiting: PeerConnection[] = [];
  private pendingHandshakes = 0;
  private numPieces: number | undefined;
  /** The port peers reach us on from outside, once a router forwards a different one. */
  publicPort: number;
  private handler: ((conn: PeerConnection) => void) | undefined;

  private constructor(
    private readonly server: net.Server,
    /** The port actually bound. */
    readonly port: number,
    private readonly options: PeerListenerOptions,
  ) {
    this.numPieces = options.numPieces;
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

  /** Stops listening and closes every connection this listener accepted. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.controller.abort();
    await closed;
  }

  private async accept(socket: net.Socket): Promise<void> {
    if (this.controller.signal.aborted || this.pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
      socket.on('error', () => undefined);
      socket.destroy();
      return;
    }
    this.pendingHandshakes += 1;
    try {
      const { numPieces } = this;
      const conn = await PeerConnection.accept(socket, {
        ...this.options,
        ...(numPieces !== undefined && { numPieces }),
        signal: this.controller.signal,
      });
      if (conn.numPieces !== this.numPieces) {
        void conn.close(); // see setNumPieces()
      } else if (this.handler) {
        this.handler(conn);
      } else if (this.waiting.length < MAX_WAITING_PEERS) {
        this.waiting.push(conn);
      } else {
        void conn.close();
      }
    } catch (err) {
      if (!this.controller.signal.aborted) {
        this.options.log?.(`Incoming peer rejected: ${errorMessage(err)}`, 'peer-failure');
      }
    } finally {
      this.pendingHandshakes -= 1;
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
