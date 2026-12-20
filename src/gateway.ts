import { execFile } from 'child_process';
import * as dgram from 'dgram';
import * as fs from 'fs/promises';
import { isIPv4 } from 'net';

/** Whether an IPv4 address belongs to a home or office network, behind a router. */
export function isPrivateIPv4(ip: string): boolean {
  if (!isIPv4(ip)) {
    return false;
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Reads the default gateway from Linux's `/proc/net/route` (addresses are little-endian hex). */
export function parseProcNetRoute(text: string): string | undefined {
  for (const line of text.split('\n').slice(1)) {
    const [, destination, gateway, flags] = line.trim().split(/\s+/);
    const RTF_GATEWAY = 0x2;
    if (destination === '00000000' && /^[0-9a-f]{8}$/i.test(gateway ?? '') && parseInt(flags ?? '0', 16) & RTF_GATEWAY) {
      return [...Buffer.from(gateway as string, 'hex').reverse()].join('.');
    }
  }
  return undefined;
}

/** Reads the default gateway from `route -n get default` (macOS, BSD). */
export function parseRouteGet(text: string): string | undefined {
  return /^\s*gateway:\s*(\d+\.\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1];
}

/** Reads the default gateway from `route print -4 0.0.0.0` (Windows). */
export function parseRoutePrint(text: string): string | undefined {
  return /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s/m.exec(text)?.[1];
}

/** The router's address, or `undefined` if there is none we can use (for example on a VPN or a public server). */
export async function findGateway(signal: AbortSignal): Promise<string | undefined> {
  const run = (command: string, args: string[]): Promise<string> =>
    new Promise((resolve, reject) =>
      execFile(command, args, { signal, timeout: 3_000, windowsHide: true }, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
  try {
    const gateway =
      process.platform === 'linux'
        ? parseProcNetRoute(await fs.readFile('/proc/net/route', 'utf8'))
        : process.platform === 'win32'
          ? parseRoutePrint(await run('route', ['print', '-4', '0.0.0.0']))
          : parseRouteGet(await run('/sbin/route', ['-n', 'get', 'default']));
    return gateway !== undefined && isPrivateIPv4(gateway) ? gateway : undefined;
  } catch {
    return undefined;
  }
}

/** Opens a UDP socket that only exchanges packets with `host:port`. Its `address()` is ours on that network. */
export async function connectUdp(host: string, port: number): Promise<dgram.Socket> {
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(port, host, () => {
        socket.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    socket.close();
    throw err;
  }
  return socket;
}

/** This computer's address on the network it reaches `host` through. Sends nothing. */
export async function localAddressFor(host: string): Promise<string> {
  const socket = await connectUdp(host, 9);
  const { address } = socket.address();
  socket.close();
  return address;
}
