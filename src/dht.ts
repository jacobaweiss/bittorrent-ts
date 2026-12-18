import * as crypto from 'crypto';
import * as dgram from 'dgram';
import { Resolver } from 'dns/promises';
import { isIPv4 } from 'net';
import { asBuffer, asDict, BencodeDict, decode, encode } from './bencode';
import { isConnectablePeer, isLoopbackIp, parseCompactPeers, parseCompactPeers6, PeerAddress } from './tracker';

/**
 * Read-only DHT client (BEP 5, BEP 43): finds peers for a torrent by walking
 * the DHT toward its info hash. It marks every query `ro: 1` and answers none,
 * so other nodes don't add it to their routing tables.
 *
 * IPv4 nodes only. Peers may still be IPv6, if a node returns any.
 */

export const DEFAULT_DHT_BOOTSTRAP: readonly string[] = [
  'router.bittorrent.com:6881',
  'dht.transmissionbt.com:6881',
  'router.utorrent.com:6881',
];
export const DEFAULT_DHT_QUERY_TIMEOUT_MS = 2_000;
/** Queries in flight at once during a lookup (BEP 5's alpha). */
const ALPHA = 3;
/** The lookup ends once this many of the closest nodes have answered (BEP 5's K). */
const K = 8;
/** Limits per lookup, so bad nodes can't keep it going or fill memory. */
export const MAX_LOOKUP_QUERIES = 200;
const MAX_LOOKUP_NODES = 1_000;
export const MAX_LOOKUP_PEERS = 1_000;
/** Read at most this many nodes or peers from one response. */
const MAX_PER_RESPONSE = 100;

const NODE_ID_LENGTH = 20;
const COMPACT_NODE_LENGTH = NODE_ID_LENGTH + 6;

interface PendingQuery {
  address: string;
  port: number;
  resolve: (response: BencodeDict | undefined) => void;
}

interface LookupNode {
  ip: string;
  port: number;
  /** Unknown for bootstrap nodes until they answer. */
  id?: Buffer;
  state: 'new' | 'querying' | 'answered' | 'failed';
}

export interface DhtClientOptions {
  /** `host:port` of nodes to start from. */
  bootstrap?: readonly string[];
  queryTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface LookupResult {
  /** Distinct peers found. */
  peers: number;
  /** Nodes that answered. */
  answered: number;
}

/** Parses `host:port` (or `[ipv6]:port`). */
export function parseHostPort(value: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:[\]\s]+)):(\d{1,5})$/.exec(value);
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (host === undefined || port < 1 || port > 65535) {
    throw new Error(`Invalid address "${value}": expected <host>:<port>`);
  }
  return { host, port };
}

/** Decodes a `nodes` string: 26 bytes each, a 20-byte id and a compact IPv4 address. */
function parseCompactNodes(nodes: Buffer): Array<{ id: Buffer; ip: string; port: number }> {
  if (nodes.length % COMPACT_NODE_LENGTH !== 0) {
    throw new Error(`Invalid compact "nodes": byte length ${nodes.length} is not a multiple of ${COMPACT_NODE_LENGTH}`);
  }
  const result = [];
  for (let at = 0; at < nodes.length && result.length < MAX_PER_RESPONSE; at += COMPACT_NODE_LENGTH) {
    const [address] = parseCompactPeers(nodes.subarray(at + NODE_ID_LENGTH, at + COMPACT_NODE_LENGTH));
    result.push({ id: Buffer.from(nodes.subarray(at, at + NODE_ID_LENGTH)), ...(address as PeerAddress) });
  }
  return result;
}

/** Decodes a `values` list: one compact address (6 or 18 bytes) per entry. Bad entries are skipped. */
function parseValues(values: unknown): PeerAddress[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return values.slice(0, MAX_PER_RESPONSE).flatMap((value: unknown) => {
    if (!Buffer.isBuffer(value)) return [];
    if (value.length === 6) return parseCompactPeers(value);
    if (value.length === 18) return parseCompactPeers6(value);
    return [];
  });
}

/** Orders ids by XOR distance to `target`. */
function compareDistance(target: Buffer, a: Buffer, b: Buffer): number {
  for (let i = 0; i < NODE_ID_LENGTH; i += 1) {
    const t = target[i] as number;
    const diff = ((a[i] as number) ^ t) - ((b[i] as number) ^ t);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** KRPC queries and peer lookups over one UDP socket. */
export class DhtClient {
  private readonly nodeId = crypto.randomBytes(NODE_ID_LENGTH);
  private readonly pending = new Map<string, PendingQuery>();
  /** Nodes that answered the last lookup: the next one starts from them. */
  private knownNodes: Array<{ ip: string; port: number; id: Buffer }> = [];
  private nextTransaction = crypto.randomInt(0x10000);
  private closed = false;
  // Not dns.lookup(), which can't be cancelled and would hold up Ctrl+C.
  private readonly resolver = new Resolver({ timeout: 3_000, tries: 2 });

  private constructor(
    private readonly socket: dgram.Socket,
    private readonly options: DhtClientOptions,
  ) {
    socket.on('message', (packet, from) => this.handlePacket(packet, from));
    // For example an unreachable network: the affected queries just time out.
    socket.on('error', () => undefined);
  }

  /** Opens the UDP socket on a port chosen by the OS. */
  static async open(options: DhtClientOptions = {}): Promise<DhtClient> {
    const socket = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    return new DhtClient(socket, options);
  }

  /** Closes the socket. Queries in progress end unanswered, and so do lookups. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.resolver.cancel();
    for (const query of [...this.pending.values()]) {
      query.resolve(undefined);
    }
    await new Promise<void>((resolve) => this.socket.close(() => resolve()));
  }

  /**
   * Iterative `get_peers`: keeps asking the closest known nodes for closer
   * ones until the K closest have all answered. `onPeers` receives new peers
   * as they're found. Never rejects because of what other nodes do.
   */
  async lookup(infoHash: Buffer, onPeers: (peers: PeerAddress[]) => void): Promise<LookupResult> {
    const nodes = new Map<string, LookupNode>();
    const seenPeers = new Set<string>();
    let answered = 0;
    let queries = 0;

    const addNode = (ip: string, port: number, id?: Buffer): void => {
      const key = `${ip}:${port}`;
      if (nodes.size < MAX_LOOKUP_NODES && !nodes.has(key)) {
        nodes.set(key, { ip, port, state: 'new', ...(id && { id }) });
      }
    };
    for (const node of this.knownNodes) {
      addNode(node.ip, node.port, node.id);
    }
    if (nodes.size < K) {
      (await this.resolveBootstrap()).forEach(({ ip, port }) => addNode(ip, port));
    }

    /** The closest unqueried node among the K closest usable ones; bootstrap nodes go first. */
    const nextNode = (): LookupNode | undefined => {
      const usable = [...nodes.values()].filter((n) => n.state !== 'failed');
      const bootstrap = usable.find((n) => !n.id && n.state === 'new');
      if (bootstrap) {
        return bootstrap;
      }
      return usable
        .filter((n) => n.id)
        .sort((a, b) => compareDistance(infoHash, a.id as Buffer, b.id as Buffer))
        .slice(0, K)
        .find((n) => n.state === 'new');
    };

    const visit = async (node: LookupNode): Promise<void> => {
      node.state = 'querying';
      // Routers are for joining the DHT, so ask them only for nodes.
      const response = node.id
        ? await this.query(node, 'get_peers', { info_hash: infoHash, want: ['n4'] })
        : await this.query(node, 'find_node', { target: infoHash, want: ['n4'] });
      if (!response) {
        node.state = 'failed';
        return;
      }
      try {
        const id = asBuffer(response['id'], 'id');
        if (id.length !== NODE_ID_LENGTH) {
          throw new Error(`Invalid node id length ${id.length}`);
        }
        // Only a node on this machine can know about others on this machine.
        const local = isLoopbackIp(node.ip);
        const usable = (address: PeerAddress): boolean =>
          isConnectablePeer(address) && (local || !isLoopbackIp(address.ip));
        const found = response['nodes'] === undefined ? [] : parseCompactNodes(asBuffer(response['nodes'], 'nodes'));
        const peers = parseValues(response['values']).filter((peer) => {
          const key = `${peer.ip}|${peer.port}`;
          if (!usable(peer) || seenPeers.has(key) || seenPeers.size >= MAX_LOOKUP_PEERS) {
            return false;
          }
          seenPeers.add(key);
          return true;
        });
        answered += 1;
        // A bootstrap node can also be an ordinary node that stores peers, so
        // once its id is known it may be asked again, for peers.
        node.state = node.id ? 'answered' : 'new';
        node.id = Buffer.from(id);
        found.filter(usable).forEach((n) => addNode(n.ip, n.port, n.id));
        if (peers.length > 0) {
          onPeers(peers);
        }
      } catch {
        node.state = 'failed'; // malformed response
      }
    };

    const active = new Set<Promise<void>>();
    while (!this.closed) {
      while (active.size < ALPHA && queries < MAX_LOOKUP_QUERIES) {
        const node = nextNode();
        if (!node) {
          break;
        }
        queries += 1;
        const visiting: Promise<void> = visit(node).finally(() => active.delete(visiting));
        active.add(visiting);
      }
      if (active.size === 0) {
        break;
      }
      await Promise.race(active);
    }

    const good = [...nodes.values()].filter((n) => n.state === 'answered');
    if (good.length > 0) {
      this.knownNodes = good
        .map((n) => ({ ip: n.ip, port: n.port, id: n.id as Buffer }))
        .sort((a, b) => compareDistance(infoHash, a.id, b.id))
        .slice(0, 4 * K);
    } else {
      this.knownNodes = []; // start from the routers again
    }
    return { peers: seenPeers.size, answered };
  }

  private async resolveBootstrap(): Promise<PeerAddress[]> {
    const resolved = await Promise.all(
      (this.options.bootstrap ?? DEFAULT_DHT_BOOTSTRAP).map(async (entry): Promise<PeerAddress[]> => {
        try {
          const { host, port } = parseHostPort(entry);
          const ip = isIPv4(host) ? host : (await this.resolver.resolve4(host))[0];
          return ip === undefined ? [] : [{ ip, port }];
        } catch {
          return []; // this one is unavailable; the caller warns if none answers
        }
      }),
    );
    return resolved.flat();
  }

  /** Sends a query. Resolves with the response's `r`, or `undefined` on an error, a timeout, or `close()`. */
  private query(to: PeerAddress, method: string, args: BencodeDict): Promise<BencodeDict | undefined> {
    if (this.closed) {
      return Promise.resolve(undefined);
    }
    // At most ALPHA queries are pending, so a free 2-byte id is always near.
    const transaction = Buffer.alloc(2);
    do {
      this.nextTransaction = (this.nextTransaction + 1) % 0x10000;
      transaction.writeUInt16BE(this.nextTransaction);
    } while (this.pending.has(transaction.toString('hex')));
    const key = transaction.toString('hex');

    return new Promise((resolve) => {
      const settle = (response: BencodeDict | undefined): void => {
        clearTimeout(timer);
        this.pending.delete(key);
        resolve(response);
      };
      const timer = setTimeout(() => settle(undefined), this.options.queryTimeoutMs ?? DEFAULT_DHT_QUERY_TIMEOUT_MS);
      this.pending.set(key, { address: to.ip, port: to.port, resolve: settle });
      const packet = encode({ t: transaction, y: 'q', q: method, a: { id: this.nodeId, ...args }, ro: 1 });
      this.socket.send(packet, to.port, to.ip, (err) => err && settle(undefined));
    });
  }

  /** Matches a packet to a query by transaction id and sender. Anything else is ignored, queries included. */
  private handlePacket(packet: Buffer, from: dgram.RemoteInfo): void {
    try {
      const message = asDict(decode(packet));
      const query = this.pending.get(asBuffer(message['t']).toString('hex'));
      if (!query || query.address !== from.address || query.port !== from.port) {
        return;
      }
      const type = asBuffer(message['y']).toString('latin1');
      if (type === 'r') {
        query.resolve(asDict(message['r']));
      } else if (type === 'e') {
        query.resolve(undefined);
      }
    } catch {
      // Malformed packet.
    }
  }
}

/** While the download is short of peers, look again after this long, doubling each time. */
export const DEFAULT_DHT_MIN_GAP_MS = 60_000;
/** The longest time between lookups while more peers would help. */
export const DEFAULT_DHT_INTERVAL_MS = 5 * 60_000;

export interface DhtPeerFinderOptions extends DhtClientOptions {
  onPeers: (peers: PeerAddress[]) => void;
  /** Whether more peers would help. Lookups are skipped while this returns `false`. */
  wantMorePeers: () => boolean;
  minGapMs?: number;
  intervalMs?: number;
}

/** Runs DHT lookups for one torrent for the length of a download: one at the start, then more while peers are short. */
export class DhtPeerFinder {
  private client: DhtClient | undefined;
  private timer: NodeJS.Timeout | undefined;
  private nextAt = 0;
  private lastLookupAt = 0;
  private gapMs: number;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly infoHash: Buffer,
    private readonly options: DhtPeerFinderOptions,
  ) {
    this.gapMs = options.minGapMs ?? DEFAULT_DHT_MIN_GAP_MS;
  }

  /** Starts the first lookup and returns at once. */
  start(): void {
    this.running = this.run();
  }

  /** The download is short of peers: look again soon (does nothing during a lookup). */
  requestMorePeers(): void {
    const earliest = this.lastLookupAt + (this.options.minGapMs ?? DEFAULT_DHT_MIN_GAP_MS);
    if (this.timer && !this.stopped && earliest < this.nextAt) {
      this.schedule(earliest);
    }
  }

  /** Ends any lookup and closes the socket. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.client?.close();
    await this.running;
  }

  private schedule(at: number): void {
    clearTimeout(this.timer);
    this.nextAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.options.wantMorePeers()) {
        this.start();
      } else {
        this.gapMs = this.options.minGapMs ?? DEFAULT_DHT_MIN_GAP_MS;
        this.schedule(Date.now() + (this.options.intervalMs ?? DEFAULT_DHT_INTERVAL_MS));
      }
    }, Math.max(0, at - Date.now()));
  }

  private async run(): Promise<void> {
    const { log } = this.options;
    try {
      this.client ??= await DhtClient.open(this.options);
      if (this.stopped) {
        await this.client.close(); // stop() ran while the socket was opening
        return;
      }
      const { peers, answered } = await this.client.lookup(this.infoHash, this.options.onPeers);
      if (this.stopped) {
        return;
      }
      if (answered === 0) {
        log?.('DHT lookup failed: no DHT node answered (is UDP blocked?)');
      } else {
        log?.(`DHT lookup found ${peers} peer${peers === 1 ? '' : 's'} (${answered} nodes answered)`);
      }
    } catch (err) {
      log?.(`DHT lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!this.stopped) {
      this.lastLookupAt = Date.now();
      this.schedule(this.lastLookupAt + this.gapMs);
      this.gapMs = Math.min(this.gapMs * 2, this.options.intervalMs ?? DEFAULT_DHT_INTERVAL_MS);
    }
  }
}
