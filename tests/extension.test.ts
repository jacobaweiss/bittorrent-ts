import { encode } from '../src/bencode';
import { encodeExtendedHandshake, MAX_PEX_PEERS, parseExtendedHandshake, parsePex } from '../src/extension';
import { CLIENT_VERSION } from '../src/version';

it('has the same version as package.json', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { name, version } = require('../package.json') as { name: string; version: string };
  expect(CLIENT_VERSION).toBe(`${name} ${version}`);
});

describe('extended handshake', () => {
  it('encodes what we support', () => {
    expect(encodeExtendedHandshake({ pex: true, version: 'x 1', reqq: 64, port: 6881 }).toString()).toBe(
      'd1:md6:ut_pexi1ee1:pi6881e4:reqqi64e1:v3:x 1e',
    );
    expect(encodeExtendedHandshake({ pex: false, version: 'x', reqq: 1 }).toString()).toBe('d1:mde4:reqqi1e1:v1:xe');
  });

  it('keeps only valid fields', () => {
    const parsed = parseExtendedHandshake(
      encode({ m: { ut_pex: 3, off: 0, big: 256, text: 'x' }, reqq: -5, v: `Evil\u001b]0;pwn\u0007${'x'.repeat(200)}` }),
    );
    expect([...parsed.extensions]).toEqual([['ut_pex', 3]]);
    expect(parsed.reqq).toBeUndefined();
    expect(parsed.version).toMatch(/^Evil\]0;pwnx+$/);
    expect(parsed.version).toHaveLength(64);
  });

  it('accepts a dictionary without m, and rejects anything else', () => {
    expect(parseExtendedHandshake(Buffer.from('de')).extensions.size).toBe(0);
    expect(() => parseExtendedHandshake(Buffer.from('le'))).toThrow(/Expected dictionary/);
    expect(() => parseExtendedHandshake(Buffer.alloc(0))).toThrow();
  });
});

describe('parsePex', () => {
  it('reads IPv4 and IPv6 peers, skipping unusable ones', () => {
    const v6 = Buffer.concat([Buffer.from('20010db8000000000000000000000001', 'hex'), Buffer.from([0x1a, 0xe1])]);
    const payload = encode({
      added: Buffer.from([1, 2, 3, 4, 0x1a, 0xe1, 5, 6, 7, 8, 0, 0]), // the second has port 0
      'added.f': Buffer.from([0, 0]),
      added6: v6,
      dropped: Buffer.from([9, 9, 9, 9, 0, 1]),
    });
    expect(parsePex(payload)).toEqual([
      { ip: '1.2.3.4', port: 6881 },
      { ip: '2001:db8::1', port: 6881 },
    ]);
    expect(parsePex(Buffer.from('de'))).toEqual([]);
  });

  it('caps the number of peers and rejects broken lists', () => {
    const many = Buffer.alloc(6 * (MAX_PEX_PEERS + 50), 1);
    expect(parsePex(encode({ added: many }))).toHaveLength(MAX_PEX_PEERS);
    expect(() => parsePex(encode({ added: Buffer.alloc(7) }))).toThrow(/multiple of 6/);
    expect(() => parsePex(encode({ added: 5 }))).toThrow();
  });
});
