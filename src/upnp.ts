import * as dgram from 'dgram';
import { isPrivateIPv4, localAddressFor } from './gateway';
import { PortMapping } from './nat-pmp';
import { errorMessage } from './errors';

/** Asks a router to forward a TCP port with UPnP (Internet Gateway Device, versions 1 and 2). */

export const SSDP_ADDRESS = { host: '239.255.255.250', port: 1900 };
/** Wait this long for routers to answer the search. */
export const DEFAULT_SEARCH_MS = 2_000;
/** Once one has answered, wait only this much longer for others. */
const SEARCH_GRACE_MS = 300;
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ROUTERS = 5;
/** If the port is taken on the router, try this many after it. */
const EXTERNAL_PORT_ATTEMPTS = 5;
const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
];
const CONNECTION_SERVICE = /^urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d+$/;

const ERROR_CONFLICT = 718;
const ERROR_ONLY_PERMANENT = 725;

export interface UpnpOptions {
  internalPort: number;
  externalPort: number;
  lifetimeSeconds: number;
  /** Ends the search for a router. */
  signal: AbortSignal;
  /** Ends requests that change the router's settings. Cutting one off can leave a port open, so this may come later. */
  mapSignal: AbortSignal;
  /** Where to send the search. Default: the UPnP multicast address. */
  ssdp?: { host: string; port: number };
  searchMs?: number;
}

export class UpnpError extends Error {
  constructor(
    readonly code: number | undefined,
    description: string,
  ) {
    super(`the router refused: ${description}`);
    this.name = 'UpnpError';
  }
}

interface ConnectionService {
  type: string;
  controlUrl: string;
}

/** Finds a router and forwards a port. Throws with the reasons if none does. */
export async function mapWithUpnp(options: UpnpOptions): Promise<PortMapping> {
  const locations = await findRouters(options);
  if (locations.length === 0) {
    throw new Error('UPnP: no router answered');
  }
  const errors: string[] = [];
  for (const location of locations) {
    options.signal.throwIfAborted();
    try {
      const services = parseDeviceDescription(await request(location, {}, options.signal), location);
      if (services.length === 0) {
        throw new Error('the router offers no port forwarding');
      }
      const internalClient = await localAddressFor(new URL(location).hostname);
      for (const service of services) {
        try {
          return await addMapping(service, internalClient, options);
        } catch (err) {
          errors.push(`UPnP: ${describe(err)}`);
        }
      }
    } catch (err) {
      errors.push(`UPnP: ${describe(err)}`);
    }
  }
  throw new Error([...new Set(errors)].join('; '));
}

function describe(err: unknown): string {
  return errorMessage(err);
}

/** SSDP search. Returns the description URLs of the routers that answered. */
async function findRouters({ signal, ssdp = SSDP_ADDRESS, searchMs = DEFAULT_SEARCH_MS }: UpnpOptions): Promise<string[]> {
  signal.throwIfAborted();
  const socket = dgram.createSocket('udp4');
  const locations = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let finish: () => void = () => undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      finish = resolve;
      signal.addEventListener('abort', finish, { once: true });
      socket.on('error', reject);
      socket.on('message', (packet, from) => {
        const location = parseSearchResponse(packet.toString('latin1'), from.address);
        if (location !== undefined && locations.size < MAX_ROUTERS && !locations.has(location)) {
          locations.add(location);
          if (locations.size === 1) {
            clearTimeout(timer);
            timer = setTimeout(resolve, SEARCH_GRACE_MS);
          }
        }
      });
      socket.bind(0, () => {
        const search = (): void => {
          for (const target of SEARCH_TARGETS) {
            const message =
              `M-SEARCH * HTTP/1.1\r\nHOST: ${ssdp.host}:${ssdp.port}\r\n` +
              `MAN: "ssdp:discover"\r\nMX: 1\r\nST: ${target}\r\n\r\n`;
            socket.send(message, ssdp.port, ssdp.host, () => undefined);
          }
        };
        search();
        timer = setTimeout(() => {
          search(); // UDP packets get lost
          timer = setTimeout(resolve, searchMs / 2);
        }, searchMs / 2);
      });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', finish);
    socket.close();
  }
  signal.throwIfAborted();
  return [...locations];
}

/**
 * The description URL in a search response. It must be on the device that
 * answered, on the local network: otherwise any device there could make us
 * send requests to a third party.
 */
export function parseSearchResponse(text: string, from: string): string | undefined {
  if (!/^HTTP\/1\.[01] 200/.test(text) || !(isPrivateIPv4(from) || from.startsWith('127.'))) {
    return undefined;
  }
  const value = /^location:[ \t]*(\S+)[ \t]*\r?$/im.exec(text)?.[1];
  if (value === undefined || !URL.canParse(value)) {
    return undefined;
  }
  const url = new URL(value);
  return url.protocol === 'http:' && url.hostname === from ? url.href : undefined;
}

/** The services in a device description that can forward ports, on the same host only. */
export function parseDeviceDescription(xml: string, location: string): ConnectionService[] {
  const base = element(xml, 'URLBase') || location;
  // Split rather than match with a regex, which could take very long on hostile input.
  return xml.split('<service>').slice(1).flatMap((part): ConnectionService[] => {
    const type = element(part, 'serviceType');
    const control = element(part, 'controlURL');
    if (type === undefined || control === undefined || !CONNECTION_SERVICE.test(type) || !URL.canParse(control, base)) {
      return [];
    }
    const url = new URL(control, base);
    const sameHost = url.protocol === 'http:' && url.hostname === new URL(location).hostname;
    return sameHost ? [{ type, controlUrl: url.href }] : [];
  });
}

/** The text of the first `<name>` element. */
function element(xml: string, name: string): string | undefined {
  const start = xml.indexOf(`<${name}>`);
  const end = start === -1 ? -1 : xml.indexOf(`</${name}>`, start);
  return end === -1
    ? undefined
    : xml.slice(start + name.length + 2, end).trim().replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

async function addMapping(
  service: ConnectionService,
  internalClient: string,
  options: Pick<UpnpOptions, 'internalPort' | 'externalPort' | 'lifetimeSeconds' | 'mapSignal'>,
): Promise<PortMapping> {
  let { externalPort, lifetimeSeconds } = options;
  for (let conflicts = 0; ; ) {
    try {
      await call(service, 'AddPortMapping', {
        NewRemoteHost: '',
        NewExternalPort: externalPort,
        NewProtocol: 'TCP',
        NewInternalPort: options.internalPort,
        NewInternalClient: internalClient,
        NewEnabled: 1,
        NewPortMappingDescription: 'bittorrent-ts',
        NewLeaseDuration: lifetimeSeconds,
      }, options.mapSignal);
      break;
    } catch (err) {
      const code = err instanceof UpnpError ? err.code : undefined;
      if (code === ERROR_ONLY_PERMANENT && lifetimeSeconds !== 0) {
        lifetimeSeconds = 0;
      } else if (code === ERROR_CONFLICT && conflicts < EXTERNAL_PORT_ATTEMPTS && externalPort < 65535) {
        conflicts += 1;
        externalPort += 1;
      } else {
        throw err;
      }
    }
  }
  return {
    method: 'UPnP',
    externalPort,
    lifetimeSeconds,
    renew: (signal) => addMapping(service, internalClient, { ...options, externalPort, lifetimeSeconds, mapSignal: signal }),
    remove: async (signal) => {
      await call(service, 'DeletePortMapping', {
        NewRemoteHost: '',
        NewExternalPort: externalPort,
        NewProtocol: 'TCP',
      }, signal);
    },
  };
}

/** One SOAP call. The arguments must not need XML escaping. */
async function call(
  { type, controlUrl }: ConnectionService,
  action: string,
  args: Record<string, string | number>,
  signal: AbortSignal,
): Promise<void> {
  const fields = Object.entries(args).map(([name, value]) => `<${name}>${value}</${name}>`).join('');
  await request(controlUrl, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${type}#${action}"` },
    body:
      '<?xml version="1.0"?>\r\n' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      `<s:Body><u:${action} xmlns:u="${type}">${fields}</u:${action}></s:Body></s:Envelope>\r\n`,
  }, signal);
}

async function request(url: string, init: RequestInit, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) {
    text += decoder.decode(chunk as Uint8Array, { stream: true });
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new Error('the router sent too much data');
    }
  }
  if (!response.ok) {
    const code = Number(element(text, 'errorCode'));
    // Shown in the terminal, so keep only harmless characters.
    const description = element(text, 'errorDescription')?.replace(/[^\w .,-]/g, '').slice(0, 80);
    throw new UpnpError(code || undefined, description || (code ? `UPnP error ${code}` : `HTTP ${response.status}`));
  }
  return text;
}
