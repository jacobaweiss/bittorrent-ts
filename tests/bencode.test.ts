import {
  rawDictValue,
  asBuffer,
  asDict,
  asList,
  asNumber,
  asString,
  decode,
  encode,
} from '../src/bencode';

describe('bencode', () => {
  describe('encode', () => {
    describe('strings', () => {
      it('encodes strings properly', () => {
        expect(encode('abc123').toString()).toEqual('6:abc123');
      });
    });

    describe('numbers', () => {
      it('encodes numbers properly', () => {
        expect(encode(12345).toString()).toEqual('i12345e');
        expect(encode(-50).toString()).toEqual('i-50e');
      });
    });

    describe('lists', () => {
      it('encodes lists properly', () => {
        expect(encode(['bencode', -20]).toString()).toEqual('l7:bencodei-20ee');
      });
    });

    describe('objects', () => {
      it('encodes objects properly', () => {
        const obj = {
          wiki: 'bencode',
          meaning: 42,
        };

        expect(encode(obj).toString()).toEqual('d7:meaningi42e4:wiki7:bencodee');
      });
    });
  });

  describe('decode', () => {
    describe('strings', () => {
      it('decodes strings properly', () => {
        const encoded = encode('abc123');
        expect(decode(encoded).toString()).toEqual('abc123');
      });
    });

    describe('numbers', () => {
      it('decodes numbers properly', () => {
        expect(decode(encode(12345))).toEqual(12345);
        expect(decode(encode(-50))).toEqual(-50);
      });
    });

    describe('lists', () => {
      it('decodes lists properly', () => {
        const encoded = encode(['bencode', -20]);

        expect(decode(encoded)).toEqual([Buffer.from('bencode'), -20]);
      });
    });

    describe('objects', () => {
      it('decodes objects properly', () => {
        const obj = { wiki: 'bencode', meaning: 42 };
        const encoded = encode(obj);
        const res = { wiki: Buffer.from('bencode'), meaning: 42 };

        expect(decode(encoded)).toEqual(res);
      });
    });
  });

  describe('typed helpers and edge cases', () => {
    it('round-trips dictionaries containing binary Buffer fields', () => {
      const rawPieces = Buffer.from('00ff1020fe80aabbccdd', 'hex');
      const payload = {
        announce: 'http://tracker.example.com:6969/announce',
        info: {
          length: 1024,
          name: 'binary-test.bin',
          'piece length': 512,
          pieces: rawPieces,
        },
      };

      const encoded = encode(payload);
      const root = asDict(decode(encoded), 'root');

      expect(asString(root['announce'], 'announce')).toBe(
        'http://tracker.example.com:6969/announce',
      );

      const info = asDict(root['info'], 'info');
      expect(asNumber(info['length'], 'info.length')).toBe(1024);
      expect(asString(info['name'], 'info.name')).toBe('binary-test.bin');
      expect(asNumber(info['piece length'], 'info.piece length')).toBe(512);
      expect(asBuffer(info['pieces'], 'info.pieces').equals(rawPieces)).toBe(
        true,
      );
    });

    it('rejects negative, empty, leading-zero, or non-digit string lengths', () => {
      expect(() => decode(Buffer.from('-1:a'))).toThrow(
        /Invalid bencode delimiter/,
      );
      expect(() => decode(Buffer.from('abc:a'))).toThrow(
        /Invalid bencode delimiter/,
      );
      expect(() => decode(Buffer.from(':a'))).toThrow(
        /Invalid bencode delimiter/,
      );
      expect(() => decode(Buffer.from('1a:abc'))).toThrow(
        /Invalid bencoded string length/,
      );
      expect(() => decode(Buffer.from('01:a'))).toThrow(
        /Invalid bencoded string length/,
      );
    });

    it('validates typed helpers and throws clear errors on invalid inputs', () => {
      expect(asString('already-string')).toBe('already-string');
      expect(asList([1, 'two'])).toEqual([1, 'two']);

      expect(() => asBuffer('not-a-buffer', 'pieces')).toThrow(
        'Expected Buffer for "pieces"',
      );
      expect(() => asString(123, 'announce')).toThrow(
        'Expected Bencoded string for "announce"',
      );
      expect(() => asNumber('42', 'length')).toThrow(
        'Expected number for "length"',
      );
      expect(() => asNumber(NaN, 'length')).toThrow(
        'Expected number for "length"',
      );
      expect(() => asDict(Buffer.from('abc'), 'info')).toThrow(
        'Expected dictionary for "info"',
      );
      expect(() => asDict([1, 2], 'info')).toThrow(
        'Expected dictionary for "info"',
      );
      expect(() => asDict(null, 'info')).toThrow(
        'Expected dictionary for "info"',
      );
      expect(() => asList({ a: 1 }, 'announce-list')).toThrow(
        'Expected list for "announce-list"',
      );
    });
  });

  describe('rawDictValue', () => {
    it("returns the exact bytes of a key's value, or undefined when it is missing", () => {
      const data = Buffer.from('d1:bd1:zi1e1:ai2ee1:a3:xyze');
      expect(rawDictValue(data, 'b')?.toString()).toBe('d1:zi1e1:ai2ee');
      expect(rawDictValue(data, 'a')?.toString()).toBe('3:xyz');
      expect(rawDictValue(data, 'c')).toBeUndefined();
      expect(() => rawDictValue(Buffer.from('i1e'), 'a')).toThrow(/dictionary/);
    });
  });

  it('decodes a __proto__ key as an ordinary field', () => {
    const decoded = decode(Buffer.from('d9:__proto__d1:xi1eee'));
    expect(Object.keys(decoded)).toEqual(['__proto__']);
    expect(decoded.x).toBeUndefined();
  });
});
