import * as crypto from 'crypto';
import * as dgram from 'dgram';
import { decode, encode } from '../../src/bencode';

export interface MockDhtNode {
  id: Buffer;
  port: number;
  /** Decoded queries received. */
  queries: Array<Record<string, any>>;
  close(): Promise<void>;
}

export interface MockDhtNodeOptions {
  id?: Buffer;
  /** Nodes returned for every query. Read when answering, so it may be filled in later. */
  nodes?: Array<{ id: Buffer; port: number }>;
  /** Compact peers returned for `get_peers`. */
  values?: Buffer[];
  /** Listen on ::1, and speak of IPv6 nodes. */
  ipv6?: boolean;
  /** Never answer. */
  silent?: boolean;
  /** Replaces the answer: packets to send back for a query. */
  respond?: (query: Record<string, any>) => Buffer[];
}

export function compactNodes(nodes: Array<{ id: Buffer; port: number }>): Buffer {
  return Buffer.concat(
    nodes.map(({ id, port }) => Buffer.concat([id, Buffer.from([127, 0, 0, 1, port >> 8, port & 0xff])])),
  );
}

/** Like `compactNodes`, on ::1. */
export function compactNodes6(nodes: Array<{ id: Buffer; port: number }>): Buffer {
  return Buffer.concat(
    nodes.map(({ id, port }) => Buffer.concat([id, Buffer.alloc(15), Buffer.from([1, port >> 8, port & 0xff])])),
  );
}

/** A DHT node on 127.0.0.1 (or ::1). */
export async function startMockDhtNode(options: MockDhtNodeOptions = {}): Promise<MockDhtNode> {
  const id = options.id ?? crypto.randomBytes(20);
  const queries: Array<Record<string, any>> = [];
  const socket = dgram.createSocket(options.ipv6 ? 'udp6' : 'udp4');
  socket.on('message', (packet, from) => {
    const query = decode(packet) as Record<string, any>;
    queries.push(query);
    if (options.silent) return;
    const isGetPeers = String(query['q']) === 'get_peers';
    const replies = options.respond?.(query) ?? [
      encode({
        t: query['t'],
        y: 'r',
        r: {
          id,
          ...(options.ipv6 ? { nodes6: compactNodes6(options.nodes ?? []) } : { nodes: compactNodes(options.nodes ?? []) }),
          ...(isGetPeers && { token: 'tok', ...(options.values && { values: options.values }) }),
        },
      }),
    ];
    replies.forEach((reply) => socket.send(reply, from.port, from.address));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, options.ipv6 ? '::1' : '127.0.0.1', resolve);
  });
  return {
    id,
    port: socket.address().port,
    queries,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
