import { isMagnetLink, parseMagnetLink } from '../src/magnet';

const HEX = 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a';
/** The same hash in base32. */
const BASE32 = 'YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK';

describe('parseMagnetLink', () => {
  it('reads the info hash in hex or base32, in any case', () => {
    for (const hash of [HEX, HEX.toUpperCase(), BASE32, BASE32.toLowerCase()]) {
      expect(parseMagnetLink(`magnet:?xt=urn:btih:${hash}`)).toEqual({
        infoHash: Buffer.from(HEX, 'hex'),
        infoHashHex: HEX,
        trackers: [],
        peers: [],
      });
    }
    // A hash that starts with zero bits keeps its length.
    expect(parseMagnetLink(`magnet:?xt=urn:btih:${'A'.repeat(31)}B`).infoHashHex).toBe(`${'0'.repeat(39)}1`);
  });

  it('reads the name, trackers, and peers', () => {
    const link =
      `MAGNET:?dn=My+File%20%C3%A9&xt=urn:btmh:1220aa&xt=urn:btih:${HEX}` +
      '&tr=udp%3A%2F%2Ft.example%3A80&tr.1=http%3A%2F%2Fu.example%2Fa%3Fk%3D1&tr=udp%3A%2F%2Ft.example%3A80' +
      '&x.pe=10.0.0.1:6881&x.pe=%5B2001:db8::1%5D:51413&x.pe=nonsense&x.pe=10.0.0.2:0';
    expect(isMagnetLink(link)).toBe(true);
    expect(parseMagnetLink(link)).toMatchObject({
      infoHashHex: HEX,
      displayName: 'My File é',
      trackers: ['udp://t.example:80', 'http://u.example/a?k=1'],
      peers: [
        { ip: '10.0.0.1', port: 6881 },
        { ip: '2001:db8::1', port: 51413 },
      ],
    });
  });

  it.each([
    ['magnet:', /expected "magnet:\?xt/],
    ['magnet:?dn=x', /no "xt=urn:btih/],
    [`magnet:?xt=urn:btih:${HEX}0`, /must be 40 hex or 32 base32/],
    [`magnet:?xt=urn:btih:${BASE32.slice(1)}1`, /must be 40 hex or 32 base32/],
    ['magnet:?xt=urn:btmh:1220aa', /v2 magnet links are not supported/],
  ])('rejects %s', (link, message) => {
    expect(() => parseMagnetLink(link)).toThrow(message);
  });
});
