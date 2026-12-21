import { clientName, RateMeter } from '../src/peer-detail';

describe('RateMeter', () => {
  it('averages over the last few seconds, and forgets older ones', () => {
    const start = 1_000_000;
    const meter = new RateMeter(start);
    for (let ms = 0; ms < 5000; ms += 100) meter.add(10_000, start + ms); // 100 KB/s for 5 s
    expect(meter.total).toBe(500_000);
    expect(meter.rate(start + 5000)).toBeGreaterThan(90_000);
    expect(meter.rate(start + 5000)).toBeLessThan(110_000);
    expect(meter.rate(start + 20_000)).toBe(0); // nothing since
    expect(meter.total).toBe(500_000);
  });

  it('does not inflate the rate of a peer that has only just connected', () => {
    const meter = new RateMeter(0);
    meter.add(50_000, 200);
    expect(meter.rate(200)).toBe(50_000); // over at least a second
  });
});

describe('clientName', () => {
  const id = (prefix: string): Buffer => Buffer.from(prefix.padEnd(20, 'x'), 'latin1');

  it('prefers what the peer said in its extension handshake', () => {
    expect(clientName(id('-qB4650-'), 'Transmission 4.0.5')).toBe('Transmission 4.0.5');
  });

  it('decodes Azureus, Mainline and Shadow style peer IDs', () => {
    expect(clientName(id('-qB4650-'))).toBe('qBittorrent 4.6.5');
    expect(clientName(id('-TR4050-'))).toBe('Transmission 4.0.5');
    expect(clientName(id('-ZZ1200-'))).toBe('ZZ 1.2'); // unknown, but well-formed
    expect(clientName(id('M7-4-3--'))).toBe('BitTorrent 7.4.3');
    expect(clientName(id('S58B-----'))).toBe('Shadow 5.8.11');
  });

  it('says nothing about an ID it cannot read, and never returns control characters', () => {
    expect(clientName(Buffer.alloc(20))).toBeUndefined();
    expect(clientName(id('-\u001b[31m-'))).toBeUndefined();
    expect(clientName(id('random-peer-id'))).toBeUndefined();
  });
});
