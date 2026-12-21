import * as crypto from 'crypto';
import * as dgram from 'dgram';

export interface UdpAnnounceSeen {
  infoHash: Buffer;
  peerId: Buffer;
  downloaded: number;
  left: number;
  uploaded: number;
  /** 0 none, 1 completed, 2 started, 3 stopped. */
  event: number;
  key: number;
  numwant: number;
  port: number;
}

export interface MockUdpTracker {
  announceUrl: string;
  /** Raw connect packets received. */
  connects: Buffer[];
  /** Announces with a connection id we gave out and did not expire. */
  announces: UdpAnnounceSeen[];
  close(): Promise<void>;
}

export interface MockUdpTrackerOptions {
  /** Compact peers, read when answering. */
  peers?: () => Buffer;
  interval?: number;
  leechers?: number;
  seeders?: number;
  /** Address to listen on. Default `127.0.0.1`. */
  host?: string;
  /**
   * Replaces the answer to packet `n` (from 0): the packets to send back, or
   * `undefined` for the normal answer. `normal` is that answer.
   */
  respond?: (packet: Buffer, n: number, normal: Buffer) => Buffer[] | undefined;
}

/** Builds `<action><transaction id of request><body>`. */
export function udpReply(request: Buffer, action: number, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(action, 0);
  request.copy(head, 4, 12, 16);
  return Buffer.concat([head, body]);
}

/** A BEP 15 tracker. Checks the protocol id and connection ids strictly. */
export async function startMockUdpTracker(options: MockUdpTrackerOptions = {}): Promise<MockUdpTracker> {
  const host = options.host ?? '127.0.0.1';
  const socket = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
  const connects: Buffer[] = [];
  const announces: UdpAnnounceSeen[] = [];
  const connectionIds = new Set<string>();
  let n = 0;

  const answer = (packet: Buffer): Buffer => {
    if (packet.length === 16 && packet.readBigUInt64BE(0) === 0x41727101980n && packet.readUInt32BE(8) === 0) {
      connects.push(packet);
      const id = crypto.randomBytes(8);
      connectionIds.add(id.toString('hex'));
      return udpReply(packet, 0, id);
    }
    if (packet.length !== 98 || packet.readUInt32BE(8) !== 1 || !connectionIds.has(packet.toString('hex', 0, 8))) {
      return udpReply(packet, 3, Buffer.from('bad request'));
    }
    announces.push({
      infoHash: packet.subarray(16, 36),
      peerId: packet.subarray(36, 56),
      downloaded: Number(packet.readBigUInt64BE(56)),
      left: Number(packet.readBigUInt64BE(64)),
      uploaded: Number(packet.readBigUInt64BE(72)),
      event: packet.readUInt32BE(80),
      key: packet.readUInt32BE(88),
      numwant: packet.readInt32BE(92),
      port: packet.readUInt16BE(96),
    });
    const head = Buffer.alloc(12);
    head.writeUInt32BE(options.interval ?? 1800, 0);
    head.writeUInt32BE(options.leechers ?? 0, 4);
    head.writeUInt32BE(options.seeders ?? 0, 8);
    return udpReply(packet, 1, Buffer.concat([head, options.peers?.() ?? Buffer.alloc(0)]));
  };

  socket.on('message', (packet, from) => {
    const normal = answer(packet);
    const replies = options.respond?.(packet, n, normal) ?? [normal];
    n += 1;
    replies.forEach((reply) => socket.send(reply, from.port, from.address));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, host, resolve);
  });
  const { port } = socket.address();
  return {
    announceUrl: `udp://${host.includes(':') ? `[${host}]` : host}:${port}/announce`,
    connects,
    announces,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
