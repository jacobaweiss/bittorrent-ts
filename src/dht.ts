import * as crypto from 'crypto';
import * as dgram from 'dgram';
import { Resolver } from 'dns/promises';
import { isIPv4, isIPv6 } from 'net';
import { asBuffer, asDict, BencodeDict, decode, encode } from './bencode';
import { Log } from './log';
import type { DhtDetail } from './summary';
import { isConnectablePeer, isLoopbackIp, normalizePeerIp, parseCompactPeers, parseCompactPeers6, PeerAddress } from './tracker';
import { errorMessage } from './errors';

/**
 * DHT client (BEP 5): finds peers for a torrent by walking the DHT toward its
 * info hash, and lists us there as a peer. It's a read-only node (BEP 43): it
 * marks every query `ro: 1` and answers none, so other nodes don't add it to
 * their routing tables.
 *
 * The IPv4 and IPv6 DHTs are separate networks (BEP 32), with one client each.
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
/** Nodes accept a token for 10 minutes (BEP 5). Stop using one a little earlier. */
const TOKEN_LIFETIME_MS = 9 * 60_000;
/** Longer tokens than any real node sends aren't kept. */
const MAX_TOKEN_LENGTH = 128;
/** Nodes that answered, kept to start the next lookups from, whichever torrent they're for. */
const MAX_TABLE_NODES = 256;

/** What differs between the two networks (BEP 32). */
const FAMILIES = {
  4: { socket: 'udp4', nodes: 'nodes', want: 'n4', addressLength: 6, isIP: isIPv4, parse: parseCompactPeers },
  6: { socket: 'udp6', nodes: 'nodes6', want: 'n6', addressLength: 18, isIP: isIPv6, parse: parseCompactPeers6 },
} as const;
export type DhtFamily = keyof typeof FAMILIES;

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
  token?: Buffer;
  state: 'new' | 'querying' | 'answered' | 'failed';
}

/** A node that answered a lookup. */
interface KnownNode {
  ip: string;
  port: number;
  id: Buffer;
  /** Must be shown to this node to announce to it. */
  token?: Buffer;
}

export interface DhtClientOptions {
  /** `host:port` of nodes to start from. */
  bootstrap?: readonly string[];
  queryTimeoutMs?: number;
  log?: Log;
}

export interface LookupOptions {
  /** Ends the lookup at once. Other lookups on the same client carry on. */
  signal?: AbortSignal;
  /** `host:port` of more nodes to start from, for this torrent only (a `.torrent`'s `nodes`). */
  bootstrap?: readonly string[];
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

/** Decodes a `nodes` or `nodes6` string: a 20-byte id and a compact address each. */
function parseCompactNodes(nodes: Buffer, family: DhtFamily): KnownNode[] {
  const { nodes: name, addressLength, parse, isIP } = FAMILIES[family];
  const nodeLength = NODE_ID_LENGTH + addressLength;
  if (nodes.length % nodeLength !== 0) {
    throw new Error(`Invalid compact "${name}": byte length ${nodes.length} is not a multiple of ${nodeLength}`);
  }
  const result: KnownNode[] = [];
  for (let at = 0; at < nodes.length && result.length < MAX_PER_RESPONSE; at += nodeLength) {
    const [address] = parse(nodes.subarray(at + NODE_ID_LENGTH, at + nodeLength)) as [PeerAddress];
    // An IPv6 address can be an IPv4 one in disguise, which the IPv6 socket can't reach.
    if (isIP(address.ip)) {
      result.push({ id: Buffer.from(nodes.subarray(at, at + NODE_ID_LENGTH)), ip: address.ip, port: address.port });
    }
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

/**
 * KRPC queries and peer lookups over one UDP socket. One client can run
 * lookups for any number of torrents at once.
 */
export class DhtClient {
  private readonly nodeId = crypto.randomBytes(NODE_ID_LENGTH);
  private readonly pending = new Map<string, PendingQuery>();
  /** Nodes that answered recent lookups, newest first: the next lookup, for any torrent, starts from them. */
  private table: KnownNode[] = [];
  /** For each torrent, by hex info hash: the closest nodes its last lookup found, with their tokens, and when. */
  private readonly lastLookups = new Map<string, { nodes: KnownNode[]; at: number }>();
  private nextTransaction = crypto.randomInt(0x10000);
  private closed = false;
  // Not dns.lookup(), which can't be cancelled and would hold up Ctrl+C.
  private readonly resolver = new Resolver({ timeout: 3_000, tries: 2 });

  private constructor(
    private readonly socket: dgram.Socket,
    private readonly options: DhtClientOptions,
    private readonly family: DhtFamily,
  ) {
    socket.on('message', (packet, from) => this.handlePacket(packet, from));
    // For example an unreachable network: the affected queries just time out.
    socket.on('error', () => undefined);
  }

  /** Opens the UDP socket on a port chosen by the OS. */
  static async open(options: DhtClientOptions = {}, family: DhtFamily = 4): Promise<DhtClient> {
    const socket = dgram.createSocket({ type: FAMILIES[family].socket, ipv6Only: family === 6 });
    await new Promise<void>((resolve, reject) => {
      socket.once('error', (err) => {
        socket.close();
        reject(err);
      });
      socket.bind(0, () => {
        socket.removeAllListeners('error');
        resolve();
      });
    });
    return new DhtClient(socket, options, family);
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
  async lookup(infoHash: Buffer, onPeers: (peers: PeerAddress[]) => void, options: LookupOptions = {}): Promise<LookupResult> {
    const { signal } = options;
    const stopped = (): boolean => this.closed || signal?.aborted === true;
    /** Resolves when the lookup is cut short, so that nothing waits on queries still out. */
    let onAbort = (): void => undefined;
    const aborted = new Promise<void>((resolve) => (onAbort = resolve));
    signal?.addEventListener('abort', onAbort, { once: true });
    const nodes = new Map<string, LookupNode>();
    const seenPeers = new Set<string>();
    const { nodes: nodesKey, want: family } = FAMILIES[this.family];
    const want = [family];
    let answered = 0;
    let queries = 0;

    const addNode = (ip: string, port: number, id?: Buffer): void => {
      const key = `${ip}:${port}`;
      if (nodes.size < MAX_LOOKUP_NODES && !nodes.has(key)) {
        nodes.set(key, { ip, port, state: 'new', ...(id && { id }) });
      }
    };
    const nearest = [...this.table].sort((a, b) => compareDistance(infoHash, a.id, b.id)).slice(0, 4 * K);
    for (const node of nearest) {
      addNode(node.ip, node.port, node.id);
    }
    if (nodes.size < K) {
      const bootstrap = [...(this.options.bootstrap ?? DEFAULT_DHT_BOOTSTRAP), ...(options.bootstrap ?? [])];
      const resolved = await Promise.race([this.resolveBootstrap(bootstrap), aborted.then(() => [])]);
      resolved.forEach(({ ip, port }) => addNode(ip, port));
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
        ? await this.query(node, 'get_peers', { info_hash: infoHash, want })
        : await this.query(node, 'find_node', { target: infoHash, want });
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
        const found = response[nodesKey] === undefined ? [] : parseCompactNodes(asBuffer(response[nodesKey], nodesKey), this.family);
        const { token } = response;
        if (Buffer.isBuffer(token) && token.length <= MAX_TOKEN_LENGTH) {
          node.token = Buffer.from(token);
        }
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
        if (peers.length > 0 && !stopped()) {
          onPeers(peers);
        }
      } catch {
        node.state = 'failed'; // malformed response
      }
    };

    const active = new Set<Promise<void>>();
    while (!stopped()) {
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
      await Promise.race([...active, aborted]);
    }

    const good = [...nodes.values()]
      .filter((n) => n.state === 'answered')
      .map((n) => ({ ip: n.ip, port: n.port, id: n.id as Buffer, ...(n.token && { token: n.token }) }))
      .sort((a, b) => compareDistance(infoHash, a.id, b.id));
    this.remember(good, [...nodes.values()].filter((n) => n.state === 'failed'));
    const now = Date.now();
    for (const [key, last] of this.lastLookups) {
      if (now - last.at > TOKEN_LIFETIME_MS) this.lastLookups.delete(key);
    }
    this.lastLookups.set(infoHash.toString('hex'), { nodes: good.slice(0, 4 * K), at: now });
    signal?.removeEventListener('abort', onAbort);
    return { peers: seenPeers.size, answered };
  }

  /** Keeps the nodes that answered for later lookups, and forgets those that didn't. */
  private remember(answered: KnownNode[], failed: LookupNode[]): void {
    const key = (n: { ip: string; port: number }): string => `${n.ip}:${n.port}`;
    const drop = new Set([...answered, ...failed].map(key));
    const fresh = answered.map(({ ip, port, id }) => ({ ip, port, id }));
    this.table = [...fresh, ...this.table.filter((n) => !drop.has(key(n)))].slice(0, MAX_TABLE_NODES);
  }

  /**
   * Lists us as a peer, reachable on TCP `port`, with the closest nodes that
   * answered the last lookup for `infoHash`. Returns how many accepted.
   */
  async announce(infoHash: Buffer, port: number): Promise<number> {
    const last = this.lastLookups.get(infoHash.toString('hex'));
    if (!last || Date.now() - last.at > TOKEN_LIFETIME_MS) {
      return 0;
    }
    const accepted = await Promise.all(
      last.nodes
        .filter((node) => node.token)
        .slice(0, K)
        .map((node) =>
          this.query(node, 'announce_peer', { info_hash: infoHash, port, implied_port: 0, token: node.token as Buffer }),
        ),
    );
    return accepted.filter((response) => response !== undefined).length;
  }

  private async resolveBootstrap(entries: readonly string[]): Promise<PeerAddress[]> {
    const resolved = await Promise.all(
      entries.map(async (entry): Promise<PeerAddress[]> => {
        try {
          const { host, port } = parseHostPort(entry);
          const { isIP } = FAMILIES[this.family];
          if (isIPv4(host) || isIPv6(host)) {
            // The URL parser writes an IPv6 address the way it will look in answers.
            const ip = isIPv4(host) ? host : new URL(`http://[${host}]`).hostname.slice(1, -1);
            return isIP(ip) ? [{ ip, port }] : [];
          }
          const ip = (await (this.family === 4 ? this.resolver.resolve4(host) : this.resolver.resolve6(host)))[0];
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
    // Only a few queries are pending at once, so a free 2-byte id is always near.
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
      if (!query || query.address !== normalizePeerIp(from.address) || query.port !== from.port) {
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

/**
 * Our place in the DHT: one client for each network (BEP 32), shared by every
 * torrent's lookups, so that what one lookup learns about the DHT helps the
 * next, whichever torrent it's for. The sockets open when first needed. IPv6
 * is an extra: many networks don't have it.
 */
export class DhtNode {
  private opening: Promise<DhtClient[]> | undefined;
  private closed = false;

  constructor(private readonly options: DhtClientOptions = {}) {}

  /** The clients, opening them the first time. Rejects if not even the IPv4 socket opens (it's tried again next time). */
  clients(): Promise<DhtClient[]> {
    if (this.closed) {
      return Promise.reject(new Error('The DHT is closed'));
    }
    this.opening ??= this.open().catch((err: unknown) => {
      this.opening = undefined;
      throw err;
    });
    return this.opening;
  }

  /** Closes the sockets: lookups in progress end unanswered. */
  async close(): Promise<void> {
    this.closed = true;
    const clients = await this.opening?.catch(() => []);
    await Promise.all((clients ?? []).map((client) => client.close()));
  }

  private async open(): Promise<DhtClient[]> {
    const ipv4 = await DhtClient.open(this.options, 4);
    const ipv6 = await DhtClient.open(this.options, 6).catch(() => undefined);
    if (this.closed) {
      await Promise.all([ipv4.close(), ipv6?.close()]); // close() ran while the sockets were opening
      throw new Error('The DHT is closed');
    }
    return ipv6 ? [ipv4, ipv6] : [ipv4];
  }
}

/** Nodes forget a peer after about 30 minutes, so announce again well before that. */
export const DEFAULT_DHT_ANNOUNCE_INTERVAL_MS = 15 * 60_000;
/** While the download is short of peers, look again after this long, doubling each time. */
export const DEFAULT_DHT_MIN_GAP_MS = 60_000;
/** The longest time between lookups while more peers would help. */
export const DEFAULT_DHT_INTERVAL_MS = 5 * 60_000;

export interface DhtPeerFinderOptions extends DhtClientOptions {
  /**
   * The DHT node to search through, shared with other torrents. Without one,
   * the finder opens its own from these options, and closes it on `stop()`.
   * With one, `bootstrap` lists extra nodes for this torrent only.
   */
  node?: DhtNode;
  onPeers: (peers: PeerAddress[]) => void;
  /** Whether more peers would help. Lookups are skipped while this returns `false`. */
  wantMorePeers: () => boolean;
  /**
   * The TCP port to announce in the DHT. `undefined` (for now) if we don't
   * accept connections, or the torrent is or might be private.
   */
  announcePort?: () => number | undefined;
  announceIntervalMs?: number;
  minGapMs?: number;
  intervalMs?: number;
}

/**
 * Runs DHT lookups for one torrent for the length of a download: one at the
 * start, then more while peers are short. Each lookup ends by announcing us,
 * and one is also run when the announce has to be repeated.
 */
export class DhtPeerFinder {
  private readonly node: DhtNode;
  /** Whether `node` is this finder's own, to close on `stop()`. */
  private readonly ownNode: boolean;
  private clients: DhtClient[] | undefined;
  /** Ends this torrent's lookups, not other torrents'. */
  private readonly controller = new AbortController();
  private lastAnnounceAt = -Infinity;
  private timer: NodeJS.Timeout | undefined;
  private nextAt = 0;
  private lastLookupAt = 0;
  private gapMs: number;
  private running: Promise<void> | undefined;
  private stopped = false;
  /** For the show view: whether a lookup is under way, and how the last one went. */
  private lookingUp = false;
  private last: { nodes: number; peers: number; error?: string } | undefined;

  constructor(
    private readonly infoHash: Buffer,
    private readonly options: DhtPeerFinderOptions,
  ) {
    this.gapMs = options.minGapMs ?? DEFAULT_DHT_MIN_GAP_MS;
    this.ownNode = options.node === undefined;
    this.node = options.node ?? new DhtNode(options);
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

  /** `announcePort` has changed: announce now, unless a lookup is running, which ends with that anyway. */
  announceNow(): void {
    if (this.timer && !this.stopped) {
      void this.announce();
    }
  }

  /** Ends any lookup, and closes the sockets if they're this finder's own. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller.abort();
    if (this.ownNode) {
      await this.node.close();
    }
    await this.running;
  }

  private announceIsDue(): boolean {
    const interval = this.options.announceIntervalMs ?? DEFAULT_DHT_ANNOUNCE_INTERVAL_MS;
    return this.options.announcePort?.() !== undefined && Date.now() - this.lastAnnounceAt >= interval;
  }

  private async announce(): Promise<void> {
    const port = this.options.announcePort?.();
    if (port === undefined || !this.clients) {
      return;
    }
    const accepted = (await Promise.all(this.clients.map((client) => client.announce(this.infoHash, port)))).reduce((a, b) => a + b, 0);
    if (accepted > 0 && !this.stopped) {
      this.lastAnnounceAt = Date.now();
      this.options.log?.(`Announced port ${port} to ${accepted} DHT node${accepted === 1 ? '' : 's'}`, 'info');
    }
  }

  private schedule(at: number): void {
    clearTimeout(this.timer);
    this.nextAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.options.wantMorePeers() || this.announceIsDue()) {
        this.start();
      } else {
        this.gapMs = this.options.minGapMs ?? DEFAULT_DHT_MIN_GAP_MS;
        this.schedule(Date.now() + (this.options.intervalMs ?? DEFAULT_DHT_INTERVAL_MS));
      }
    }, Math.max(0, at - Date.now()));
  }

  /** How the DHT is doing, for the show view. */
  snapshot(): DhtDetail {
    const { last } = this;
    const status = this.lookingUp ? 'updating' : last === undefined ? 'not-contacted' : last.error !== undefined ? 'error' : 'working';
    return {
      status,
      nodes: last?.nodes ?? 0,
      peers: last?.peers ?? 0,
      ...(last !== undefined && { lastLookupAt: new Date(this.lastLookupAt).toISOString() }),
      ...(this.timer !== undefined && !this.lookingUp && { nextLookupAt: new Date(this.nextAt).toISOString() }),
      ...(last?.error !== undefined && { error: last.error }),
    };
  }

  private async run(): Promise<void> {
    const { log } = this.options;
    this.lookingUp = true;
    try {
      this.clients ??= await this.node.clients();
      if (this.stopped) {
        return;
      }
      // Both networks may know the same peers.
      const seen = new Set<string>();
      const onPeers = (found: PeerAddress[]): void => {
        const fresh = found.filter(({ ip, port }) => !seen.has(`${ip}|${port}`));
        fresh.forEach(({ ip, port }) => seen.add(`${ip}|${port}`));
        if (fresh.length > 0) {
          this.options.onPeers(fresh);
        }
      };
      const lookupOptions = { signal: this.controller.signal, ...(!this.ownNode && this.options.bootstrap && { bootstrap: this.options.bootstrap }) };
      const results = await Promise.all(this.clients.map((client) => client.lookup(this.infoHash, onPeers, lookupOptions)));
      const peers = seen.size;
      const answered = results.reduce((sum, result) => sum + result.answered, 0);
      if (this.stopped) {
        return;
      }
      if (answered === 0) {
        this.last = { nodes: 0, peers, error: 'no DHT node answered (is UDP blocked?)' };
        log?.(`DHT lookup failed: ${this.last.error}`, 'warning');
      } else {
        this.last = { nodes: answered, peers };
        log?.(`DHT lookup found ${peers} peer${peers === 1 ? '' : 's'} (${answered} nodes answered)`, 'info');
        await this.announce();
      }
    } catch (err) {
      if (!this.stopped) {
        this.last = { nodes: 0, peers: 0, error: errorMessage(err) };
        log?.(`DHT lookup failed: ${this.last.error}`, 'warning');
      }
    } finally {
      this.lookingUp = false;
    }
    if (!this.stopped) {
      this.lastLookupAt = Date.now();
      this.schedule(this.lastLookupAt + this.gapMs);
      this.gapMs = Math.min(this.gapMs * 2, this.options.intervalMs ?? DEFAULT_DHT_INTERVAL_MS);
    }
  }
}
