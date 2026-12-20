import * as dgram from 'dgram';
import * as http from 'http';
import { AddressInfo } from 'net';

export interface MockNatPmpRouter {
  port: number;
  /** Every request received. */
  requests: Buffer[];
  close(): Promise<void>;
}

/** What a router does with a request: packets to send back. */
export type NatPmpBehavior = (request: Buffer) => Buffer[];

/** Grants a PCP request, or refuses it with `result`. */
export function pcpReply(request: Buffer, { externalPort = request.readUInt16BE(42), lifetime = request.readUInt32BE(4), result = 0 } = {}): Buffer {
  const reply = Buffer.from(request);
  reply[1] = 0x81;
  reply[3] = result;
  reply.writeUInt32BE(lifetime, 4);
  reply.writeUInt16BE(externalPort, 42);
  return reply;
}

/** Grants a NAT-PMP request, or refuses it with `result`. */
export function natPmpReply(request: Buffer, { externalPort = request.readUInt16BE(6), result = 0 } = {}): Buffer {
  const reply = Buffer.alloc(16);
  reply[1] = 130;
  reply.writeUInt16BE(result, 2);
  reply.writeUInt16BE(request.readUInt16BE(4), 8);
  reply.writeUInt16BE(externalPort, 10);
  reply.writeUInt32BE(request.readUInt32BE(8), 12);
  return reply;
}

/** A PCP/NAT-PMP server on 127.0.0.1. */
export async function startMockNatPmpRouter(behavior: NatPmpBehavior): Promise<MockNatPmpRouter> {
  const requests: Buffer[] = [];
  const socket = dgram.createSocket('udp4');
  socket.on('message', (packet, from) => {
    requests.push(packet);
    behavior(packet).forEach((reply) => socket.send(reply, from.port, from.address));
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    port: socket.address().port,
    requests,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

export interface SoapCall {
  action: string;
  args: Record<string, string>;
}

export interface MockUpnpRouter {
  /** Where to send the search. */
  ssdp: { host: string; port: number };
  calls: SoapCall[];
  close(): Promise<void>;
}

/** A UPnP router on 127.0.0.1. `respond` returns a UPnP error code to refuse a call. */
export async function startMockUpnpRouter(respond: (call: SoapCall) => number | undefined = () => undefined): Promise<MockUpnpRouter> {
  const calls: SoapCall[] = [];
  const service = 'urn:schemas-upnp-org:service:WANIPConnection:1';
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.end(
        '<?xml version="1.0"?><root><device><serviceList>' +
          '<service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3f</controlURL></service>' +
          `<service><serviceType>${service}</serviceType><controlURL>/ctl?a=1&amp;b=2</controlURL></service>` +
          '</serviceList></device></root>',
      );
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const action = /^"(.+)#(\w+)"$/.exec(String(req.headers['soapaction']));
      const args = Object.fromEntries([...body.matchAll(/<(New\w+)>([^<]*)<\/\1>/g)].map((m) => [m[1], m[2]]));
      const call = { action: action?.[2] ?? '', args: args as Record<string, string> };
      calls.push(call);
      const error = action?.[1] === service && req.url === '/ctl?a=1&b=2' ? respond(call) : 401;
      res.statusCode = error === undefined ? 200 : 500;
      res.end(error === undefined ? '<ok/>' : `<UPnPError><errorCode>${error}</errorCode><errorDescription>Mock${error}</errorDescription></UPnPError>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const location = `http://127.0.0.1:${(server.address() as AddressInfo).port}/desc.xml`;
  const socket = dgram.createSocket('udp4');
  socket.on('message', (packet, from) => {
    if (packet.toString().startsWith('M-SEARCH * HTTP/1.1\r\n')) {
      socket.send(`HTTP/1.1 200 OK\r\nST: x\r\nLocation: ${location}\r\n\r\n`, from.port, from.address);
    }
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    ssdp: { host: '127.0.0.1', port: socket.address().port },
    calls,
    close: async () => {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
