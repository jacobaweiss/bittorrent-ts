import { isPrivateIPv4, parseProcNetRoute, parseRouteGet, parseRoutePrint } from '../src/gateway';
import { PortMapper, PortMapperOptions } from '../src/port-mapper';
import { parseDeviceDescription, parseSearchResponse } from '../src/upnp';
import {
  NatPmpBehavior,
  natPmpReply,
  pcpReply,
  startMockNatPmpRouter,
  startMockUpnpRouter,
} from './helpers/mock-router';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function natPmpRouter(behavior: NatPmpBehavior) {
  const router = await startMockNatPmpRouter(behavior);
  cleanups.push(router.close);
  return { ...router, gateway: { host: '127.0.0.1', port: router.port } };
}

async function upnpRouter(respond?: Parameters<typeof startMockUpnpRouter>[0]) {
  const router = await startMockUpnpRouter(respond);
  cleanups.push(router.close);
  return router;
}

/** Never uses the real router: whatever isn't given is off. */
function mapper(options: Partial<PortMapperOptions>) {
  const logs: string[] = [];
  const ports: number[] = [];
  const started = new PortMapper({
    port: 7000,
    gateway: false,
    ssdp: false,
    natPmpRetryMs: [30, 30],
    ssdpSearchMs: 100,
    log: (m) => logs.push(m),
    onMapped: (p) => ports.push(p),
    ...options,
  });
  cleanups.push(() => started.stop());
  started.start();
  return { mapper: started, logs, ports };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const isPcp = (request: Buffer) => request[0] === 2;

describe('finding the gateway', () => {
  it('reads each platform\'s routing table', () => {
    expect(
      parseProcNetRoute(
        'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\n' +
          'eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\n' +
          'eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\n',
      ),
    ).toBe('192.168.0.1');
    expect(parseRouteGet('   route to: default\n    gateway: 10.0.0.1\n  interface: en0\n')).toBe('10.0.0.1');
    expect(parseRouteGet('   route to: default\n  interface: utun3\n')).toBeUndefined();
    expect(parseRoutePrint('Active Routes:\r\n          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     25\r\n')).toBe('192.168.1.1');
  });

  it('tells private addresses from public ones', () => {
    expect(['10.1.2.3', '172.16.0.1', '172.31.0.1', '192.168.1.1', '100.64.0.1'].every(isPrivateIPv4)).toBe(true);
    expect(['8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', 'fe80::1', 'x'].some(isPrivateIPv4)).toBe(false);
  });
});

describe('PCP and NAT-PMP', () => {
  it('forwards the port with PCP and removes it on stop', async () => {
    const { gateway, requests } = await natPmpRouter((r) => (isPcp(r) ? [Buffer.from('junk'), pcpReply(r)] : []));
    const { mapper: m, ports, logs } = mapper({ gateway });
    await waitFor(() => ports.length > 0);
    await m.stop();

    expect(ports).toEqual([7000]);
    expect(logs).toEqual(['The router forwards port 7000 to this computer (PCP)']);
    expect(requests).toHaveLength(2);
    const [add, remove] = requests as [Buffer, Buffer];
    expect(add).toHaveLength(60);
    expect(add.readUInt32BE(4)).toBe(3600);
    expect(add.subarray(8, 24).toString('hex')).toBe('00000000000000000000ffff7f000001');
    expect([add[36], add.readUInt16BE(40), add.readUInt16BE(42)]).toEqual([6, 7000, 7000]);
    expect(remove.readUInt32BE(4)).toBe(0);
    expect(remove.subarray(24, 36)).toEqual(add.subarray(24, 36)); // the same nonce, or it's refused
  });

  it('falls back to NAT-PMP, and reports a different external port', async () => {
    const { gateway, requests } = await natPmpRouter((r) =>
      isPcp(r) ? [Buffer.from([0, 0x81, 0, 1, 0, 0, 0, 0])] : [natPmpReply(r, { externalPort: 7123 })],
    );
    const { mapper: m, ports } = mapper({ gateway });
    await waitFor(() => ports.length > 0);
    await m.stop();
    expect(ports).toEqual([7123]);
    expect(requests.slice(1).map((r) => r.toString('hex'))).toEqual(['000200001b581b5800000e10', '000200001b58000000000000']);
  });

  it('sends the request again when it gets lost', async () => {
    let n = 0;
    const { gateway } = await natPmpRouter((r) => ((n += 1) === 1 ? [] : [pcpReply(r)]));
    const { ports } = mapper({ gateway });
    await waitFor(() => ports.length > 0);
    expect(n).toBe(2);
  });

  it('renews the mapping', async () => {
    const { gateway, requests } = await natPmpRouter((r) => [pcpReply(r)]);
    const lifetime = { minRenewMs: 20 };
    const short = await natPmpRouter((r) => [pcpReply(r, { lifetime: r.readUInt32BE(4) === 0 ? 0 : 1 })]);
    const { ports, logs } = mapper({ gateway: short.gateway, ...lifetime });
    await waitFor(() => short.requests.length >= 2);
    expect(ports).toEqual([7000]); // only a change is reported
    expect(logs).toHaveLength(1);
    mapper({ gateway, ...lifetime });
    await waitFor(() => requests.length === 1); // an hour-long one is left alone
  });

  it('says when the router refuses', async () => {
    const { gateway } = await natPmpRouter((r) => [isPcp(r) ? pcpReply(r, { result: 2 }) : natPmpReply(r, { result: 2 })]);
    const { mapper: m, logs, ports } = mapper({ gateway });
    await waitFor(() => logs.length > 0);
    expect(logs[0]).toBe(
      'Could not open port 7000 on the router: PCP: the router refused: not authorized; NAT-PMP: the router refused: not authorized',
    );
    expect(ports).toEqual([]);
    await m.stop();
  });

  it('removes a mapping that may have been made while it was being stopped', async () => {
    const { gateway, requests } = await natPmpRouter(() => []);
    const { mapper: m, logs } = mapper({ gateway, natPmpRetryMs: [60_000] });
    await waitFor(() => requests.length > 0);
    await m.stop();
    await waitFor(() => requests.length === 2);
    expect(requests[1]?.readUInt32BE(4)).toBe(0);
    expect(logs).toEqual([]);
  });
});

describe('UPnP', () => {
  it('forwards the port when PCP and NAT-PMP get no answer, and removes it on stop', async () => {
    const silent = await natPmpRouter(() => []);
    const { ssdp, calls } = await upnpRouter();
    const { mapper: m, ports, logs } = mapper({ gateway: silent.gateway, ssdp });
    await waitFor(() => ports.length > 0);
    await m.stop();
    expect(logs).toEqual(['The router forwards port 7000 to this computer (UPnP)']);
    expect(calls).toEqual([
      {
        action: 'AddPortMapping',
        args: {
          NewRemoteHost: '',
          NewExternalPort: '7000',
          NewProtocol: 'TCP',
          NewInternalPort: '7000',
          NewInternalClient: '127.0.0.1',
          NewEnabled: '1',
          NewPortMappingDescription: 'bittorrent-ts',
          NewLeaseDuration: '3600',
        },
      },
      { action: 'DeletePortMapping', args: { NewRemoteHost: '', NewExternalPort: '7000', NewProtocol: 'TCP' } },
    ]);
  });

  it('takes the next port when one is in use, and a permanent mapping if that is all there is', async () => {
    const { ssdp, calls } = await upnpRouter(({ action, args }) =>
      action === 'DeletePortMapping' ? undefined : args['NewLeaseDuration'] !== '0' ? 725 : args['NewExternalPort'] === '7000' ? 718 : undefined,
    );
    const { mapper: m, ports } = mapper({ ssdp });
    await waitFor(() => ports.length > 0);
    await m.stop();
    expect(ports).toEqual([7001]);
    expect(calls.at(-1)).toMatchObject({ action: 'DeletePortMapping', args: { NewExternalPort: '7001' } });
  });

  it('says when the router refuses, and leaves others\' mappings alone', async () => {
    const { ssdp, calls } = await upnpRouter(() => 606);
    const { mapper: m, logs } = mapper({ ssdp });
    await waitFor(() => logs.length > 0);
    expect(logs[0]).toBe('Could not open port 7000 on the router: UPnP: the router refused: Mock606');
    await m.stop();
    expect(calls.map((c) => c.action)).toEqual(['AddPortMapping']);
  });

  it('accepts only a description on the device that answered', () => {
    const answer = (location: string) => `HTTP/1.1 200 OK\r\nLOCATION: ${location}\r\n\r\n`;
    expect(parseSearchResponse(answer('http://192.168.1.1:5000/d.xml'), '192.168.1.1')).toBe('http://192.168.1.1:5000/d.xml');
    expect(parseSearchResponse(answer('http://192.168.1.9/d.xml'), '192.168.1.1')).toBeUndefined();
    expect(parseSearchResponse(answer('file:///etc/passwd'), '192.168.1.1')).toBeUndefined();
    expect(parseSearchResponse(answer('http://8.8.8.8/d.xml'), '8.8.8.8')).toBeUndefined();
    const xml = (url: string) =>
      `<service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>${url}</controlURL></service>`;
    expect(parseDeviceDescription(xml('/ctl'), 'http://192.168.1.1:5000/d.xml')).toHaveLength(1);
    expect(parseDeviceDescription(xml('http://example.com/ctl'), 'http://192.168.1.1:5000/d.xml')).toEqual([]);
    expect(parseDeviceDescription('<service>'.repeat(20_000), 'http://192.168.1.1/')).toEqual([]);
  });
});

describe('without a router', () => {
  it('only logs it', async () => {
    const closed = await natPmpRouter(() => []);
    await closed.close();
    cleanups.pop();
    const nobody = await natPmpRouter(() => []); // a UDP port that never answers the search
    const { mapper: m, logs } = mapper({ gateway: closed.gateway, ssdp: nobody.gateway });
    await waitFor(() => logs.length > 0);
    expect(logs[0]).toMatch(/PCP: no answer from the router; NAT-PMP: no answer from the router; UPnP: no router answered$/);
    await m.stop();
  });

  it('stops at once during the search', async () => {
    const nobody = await natPmpRouter(() => []);
    const { mapper: m, logs } = mapper({ ssdp: nobody.gateway, ssdpSearchMs: 60_000 });
    await waitFor(() => nobody.requests.length > 0);
    const started = Date.now();
    await m.stop();
    expect(Date.now() - started).toBeLessThan(500);
    expect(logs).toEqual([]);
  });
});
