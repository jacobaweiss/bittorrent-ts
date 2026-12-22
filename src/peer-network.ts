import { DEFAULT_DHT_BOOTSTRAP, DhtNode } from './dht';
import { Log } from './log';
import { ConnectionOptions, PeerListener } from './peer-listener';
import { PortMapper, PortMapperOptions } from './port-mapper';
import { DEFAULT_PORT } from './tracker';
import { errorMessage } from './errors';

export interface PeerNetworkOptions {
  /**
   * The port to listen on and tell trackers and peers. Default 6881. If it's
   * taken, one of the next 10 is used. 0 lets the OS choose one, once.
   */
  port?: number;
  /** Accept connections from peers. Default `false`. */
  listen?: boolean | ({ host?: string } & ConnectionOptions);
  /**
   * With `listen`, ask the router to forward the port (PCP, NAT-PMP, or UPnP),
   * so that peers outside the local network can connect. These use UDP, so
   * `udp: false` turns them off too. Default `false`.
   */
  mapPort?: boolean | Omit<PortMapperOptions, 'port' | 'log' | 'onMapped'>;
  /** Join the DHT. Default `false`. `bootstrap` lists `host:port` of nodes to start from. */
  dht?: boolean | { bootstrap?: readonly string[]; queryTimeoutMs?: number };
  /** `false` sends no UDP traffic at all: no DHT and no `mapPort`. Default `true`. */
  udp?: boolean;
  /** For what happens to the port, the router and the DHT, rather than to one torrent. */
  log?: Log;
}

/**
 * What every torrent of a process shares: the one port peers connect to, its
 * forwarding on the router, and our node in the DHT. Torrents start and stop
 * while it stays open, so the port, the router's mapping and what the DHT has
 * learnt outlast them. The daemon opens one for its lifetime, and so does a
 * foreground download for its torrents.
 */
export class PeerNetwork {
  private readonly portListeners = new Set<() => void>();
  private portMapper: PortMapper | undefined;

  private constructor(
    private readonly options: PeerNetworkOptions,
    /** Missing without `listen`, or when no port could be bound. */
    readonly listener: PeerListener | undefined,
    /** Missing when the DHT or UDP is off. */
    readonly dht: DhtNode | undefined,
  ) {}

  /** Binds the port and starts asking the router to forward it. Never rejects: a port that can't be bound is a warning. */
  static async open(options: PeerNetworkOptions = {}): Promise<PeerNetwork> {
    const udp = options.udp ?? true;
    const listener = options.listen ? await openListener(options) : undefined;
    const dhtOptions = typeof options.dht === 'object' ? options.dht : {};
    const dht =
      udp && options.dht
        ? new DhtNode({
            bootstrap: dhtOptions.bootstrap ?? DEFAULT_DHT_BOOTSTRAP,
            ...(dhtOptions.queryTimeoutMs !== undefined && { queryTimeoutMs: dhtOptions.queryTimeoutMs }),
            ...(options.log !== undefined && { log: options.log }),
          })
        : undefined;
    const network = new PeerNetwork(options, listener, dht);
    if (listener && udp && options.mapPort) {
      network.portMapper = new PortMapper({
        ...(typeof options.mapPort === 'object' && options.mapPort),
        port: listener.port,
        ...(options.log !== undefined && { log: options.log }),
        onMapped: (externalPort) => {
          if (listener.publicPort !== externalPort) {
            listener.publicPort = externalPort;
            network.portListeners.forEach((notify) => notify());
          }
        },
      });
      network.portMapper.start();
    }
    return network;
  }

  /** The port we listen on, or without a listener, the one we were asked to tell trackers. */
  get port(): number {
    return this.listener?.port ?? (this.options.port || DEFAULT_PORT);
  }

  /** The port to tell trackers and peers: the one the router forwards to us, if it forwards another. */
  get publicPort(): number {
    return this.listener?.publicPort ?? this.port;
  }

  /** The router's port, when it differs from ours. */
  get externalPort(): number | undefined {
    return this.publicPort !== this.port ? this.publicPort : undefined;
  }

  /** Calls `listener` whenever `publicPort` changes. Returns a function that stops calling it. */
  onPortChange(listener: () => void): () => void {
    this.portListeners.add(listener);
    return () => this.portListeners.delete(listener);
  }

  /** Removes the router's mapping (within its time limit), leaves the DHT and stops listening. */
  async close(): Promise<void> {
    this.portListeners.clear();
    await Promise.all([this.portMapper?.stop(), this.dht?.close(), this.listener?.close()]);
  }
}

/** Starts listening for peers. Not being able to is only a warning: we can still connect to others. */
async function openListener(options: PeerNetworkOptions): Promise<PeerListener | undefined> {
  const { log } = options;
  const port = options.port ?? DEFAULT_PORT;
  const { host, ...connection } = typeof options.listen === 'object' ? options.listen : {};
  try {
    const listener = await PeerListener.open({ ...connection, port, ...(host !== undefined && { host }), ...(log !== undefined && { log }) });
    if (port !== 0 && listener.port !== port) {
      // Someone may have forwarded the port they asked for by hand.
      log?.(`Port ${port} is in use, so peers are accepted on port ${listener.port} instead`, 'warning');
    } else {
      log?.(`Listening for peers on port ${listener.port}`, 'info');
    }
    return listener;
  } catch (err) {
    log?.(`Not accepting incoming peers: ${errorMessage(err)}`, 'warning');
    return undefined;
  }
}
