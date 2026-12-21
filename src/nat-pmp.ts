import * as crypto from 'crypto';
import * as dgram from 'dgram';
import { connectUdp } from './gateway';
import { errorMessage } from './errors';

/**
 * Asks a router to forward a TCP port with PCP (RFC 6887) or its predecessor
 * NAT-PMP (RFC 6886). Both use one UDP request and one response on port 5351.
 */

export const NAT_PMP_PORT = 5351;
/** Wait this long after each send; the last one ends the attempt. */
export const DEFAULT_NAT_PMP_RETRY_MS: readonly number[] = [250, 500, 1_000];

const PCP_VERSION = 2;
const NAT_PMP_VERSION = 0;
const OP_MAP = 1;
const OP_MAP_TCP = 2;
const RESPONSE = 0x80;
const PROTOCOL_TCP = 6;
const PCP_MAP_LENGTH = 60;
const NAT_PMP_MAP_LENGTH = 16;

const PCP_RESULTS: Record<number, string> = {
  2: 'not authorized',
  7: 'network failure',
  8: 'no resources',
  10: 'user exceeded quota',
  11: 'cannot provide external port',
  13: 'too many peers',
};
const NAT_PMP_RESULTS: Record<number, string> = {
  2: 'not authorized',
  3: 'network failure',
  4: 'out of resources',
};

/** A port forwarded on the router. */
export interface PortMapping {
  /** How it was made, for messages. */
  method: string;
  externalPort: number;
  /** When it ends unless renewed. 0 means never. */
  lifetimeSeconds: number;
  /** Asks for it again, for another `lifetimeSeconds`. */
  renew(signal: AbortSignal): Promise<PortMapping>;
  remove(signal: AbortSignal): Promise<void>;
}

export interface NatPmpOptions {
  gateway: string;
  /** The router's port. Default 5351. */
  gatewayPort?: number;
  internalPort: number;
  /** Preferred port on the router's side. */
  externalPort: number;
  lifetimeSeconds: number;
  retryMs?: readonly number[];
  /** When this aborts, a mapping that may just have been made is removed again. */
  signal: AbortSignal;
}

interface Protocol {
  name: string;
  request(externalPort: number, lifetimeSeconds: number, localAddress: string): Buffer;
  /** `undefined` for a packet that isn't the answer. Throws if the router refuses. */
  parse(packet: Buffer): { externalPort: number; lifetimeSeconds: number } | undefined;
}

function pcp(internalPort: number, nonce: Buffer): Protocol {
  return {
    name: 'PCP',
    request(externalPort, lifetimeSeconds, localAddress) {
      const packet = Buffer.alloc(PCP_MAP_LENGTH);
      packet[0] = PCP_VERSION;
      packet[1] = OP_MAP;
      packet.writeUInt32BE(lifetimeSeconds, 4);
      mappedIPv4(localAddress).copy(packet, 8);
      nonce.copy(packet, 24);
      packet[36] = PROTOCOL_TCP;
      packet.writeUInt16BE(internalPort, 40);
      packet.writeUInt16BE(externalPort, 42);
      mappedIPv4('0.0.0.0').copy(packet, 44); // any external address, as long as it's IPv4
      return packet;
    },
    parse(packet) {
      if (packet[0] === NAT_PMP_VERSION && packet.length >= 4 && ((packet[1] as number) & RESPONSE) !== 0) {
        throw new Error('the router does not support PCP');
      }
      if (packet.length < 24 || packet[0] !== PCP_VERSION || packet[1] !== (RESPONSE | OP_MAP)) {
        return undefined;
      }
      if (packet.length >= PCP_MAP_LENGTH) {
        const ours = packet.subarray(24, 36).equals(nonce) && packet.readUInt16BE(40) === internalPort;
        if (!ours) {
          return undefined;
        }
      }
      const result = packet[3] as number;
      if (result !== 0) {
        throw new Error(`the router refused: ${PCP_RESULTS[result] ?? `PCP error ${result}`}`);
      }
      return packet.length < PCP_MAP_LENGTH
        ? undefined
        : { externalPort: packet.readUInt16BE(42), lifetimeSeconds: packet.readUInt32BE(4) };
    },
  };
}

function natPmp(internalPort: number): Protocol {
  return {
    name: 'NAT-PMP',
    request(externalPort, lifetimeSeconds) {
      const packet = Buffer.alloc(12);
      packet[0] = NAT_PMP_VERSION;
      packet[1] = OP_MAP_TCP;
      packet.writeUInt16BE(internalPort, 4);
      packet.writeUInt16BE(externalPort, 6);
      packet.writeUInt32BE(lifetimeSeconds, 8);
      return packet;
    },
    parse(packet) {
      if (packet.length < 4 || packet[0] !== NAT_PMP_VERSION || packet[1] !== (RESPONSE | OP_MAP_TCP)) {
        return undefined;
      }
      const result = packet.readUInt16BE(2);
      if (result !== 0) {
        throw new Error(`the router refused: ${NAT_PMP_RESULTS[result] ?? `NAT-PMP error ${result}`}`);
      }
      if (packet.length < NAT_PMP_MAP_LENGTH || packet.readUInt16BE(8) !== internalPort) {
        return undefined;
      }
      return { externalPort: packet.readUInt16BE(10), lifetimeSeconds: packet.readUInt32BE(12) };
    },
  };
}

function mappedIPv4(ip: string): Buffer {
  return Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip.split('.').map(Number)]);
}

/** Tries PCP, then NAT-PMP. Throws with the reasons if neither works. */
export async function mapWithNatPmp(options: NatPmpOptions): Promise<PortMapping> {
  const errors: string[] = [];
  for (const protocol of [pcp(options.internalPort, crypto.randomBytes(12)), natPmp(options.internalPort)]) {
    try {
      return await map(protocol, options);
    } catch (err) {
      options.signal.throwIfAborted();
      errors.push(`${protocol.name}: ${errorMessage(err)}`);
    }
  }
  throw new Error(errors.join('; '));
}

async function map(protocol: Protocol, options: NatPmpOptions): Promise<PortMapping> {
  const { externalPort, lifetimeSeconds } = await exchange(protocol, options, options.externalPort, options.lifetimeSeconds);
  if (externalPort === 0 || lifetimeSeconds === 0) {
    throw new Error('the router made no usable mapping');
  }
  return {
    method: protocol.name,
    externalPort,
    lifetimeSeconds,
    renew: (signal) => map(protocol, { ...options, externalPort, signal }),
    remove: async (signal) => {
      await exchange(protocol, { ...options, signal }, 0, 0);
    },
  };
}

/** Sends a request until it's answered. */
async function exchange(
  protocol: Protocol,
  { gateway, gatewayPort = NAT_PMP_PORT, retryMs = DEFAULT_NAT_PMP_RETRY_MS, signal }: NatPmpOptions,
  externalPort: number,
  lifetimeSeconds: number,
): Promise<{ externalPort: number; lifetimeSeconds: number }> {
  signal.throwIfAborted();
  const socket = await connectUdp(gateway, gatewayPort);
  const packet = (port: number, lifetime: number): Buffer => protocol.request(port, lifetime, socket.address().address);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      // Typically "connection refused": nothing listens on the router's port.
      socket.on('error', () => reject(new Error('no answer from the router')));
      socket.on('message', (message) => {
        try {
          const answer = protocol.parse(message);
          if (answer) {
            resolve(answer);
          }
        } catch (err) {
          reject(err as Error);
        }
      });
      const send = (attempt: number): void => {
        const wait = retryMs[attempt];
        if (wait === undefined) {
          reject(new Error('no answer from the router'));
          return;
        }
        socket.send(packet(externalPort, lifetimeSeconds), () => undefined);
        timer = setTimeout(() => send(attempt + 1), wait);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        send(0);
      }
    });
  } catch (err) {
    if (signal.aborted && lifetimeSeconds > 0) {
      // The router may have made the mapping already, and nobody will remove it later.
      await sendAndForget(socket, packet(0, 0));
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort as () => void);
    socket.close();
  }
}

function sendAndForget(socket: dgram.Socket, packet: Buffer): Promise<void> {
  return new Promise((resolve) => socket.send(packet, () => resolve()));
}
