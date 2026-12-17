import { Bitfield } from '../src/bitfield';

describe('Bitfield', () => {
  describe('MSB-first bit layout', () => {
    it('maps piece 0 to 0x80 and piece 7 to 0x01 of byte 0', () => {
      const bf = Bitfield.createEmpty(16);
      bf.setPiece(0);
      expect(bf.buffer).toEqual(Buffer.from([0x80, 0x00]));
      bf.setPiece(7);
      expect(bf.buffer).toEqual(Buffer.from([0x81, 0x00]));
    });

    it('maps piece 8 to 0x80 of byte 1 (multi-byte boundary)', () => {
      const bf = Bitfield.createEmpty(16);
      bf.setPiece(8);
      bf.setPiece(15);
      expect(bf.buffer).toEqual(Buffer.from([0x00, 0x81]));
    });

    it('reads bits from an existing buffer', () => {
      const bf = new Bitfield(Buffer.from([0b10100000, 0b00000001]));
      const set = Array.from({ length: 16 }, (_, i) => i).filter((i) => bf.hasPiece(i));
      expect(set).toEqual([0, 2, 15]);
    });

    it('setPiece is idempotent and leaves other bits untouched', () => {
      const bf = new Bitfield(Buffer.from([0b01000000]));
      bf.setPiece(3);
      bf.setPiece(3);
      expect(bf.buffer).toEqual(Buffer.from([0b01010000]));
      expect(bf.hasPiece(1)).toBe(true);
      expect(bf.hasPiece(3)).toBe(true);
      expect(bf.hasPiece(2)).toBe(false);
    });
  });

  describe('createEmpty', () => {
    it.each([
      [0, 0],
      [1, 1],
      [8, 1],
      [9, 2],
      [16, 2],
      [17, 3],
    ])('allocates ceil(%i / 8) = %i zeroed bytes', (numPieces, bytes) => {
      const bf = Bitfield.createEmpty(numPieces);
      expect(bf.buffer).toEqual(Buffer.alloc(bytes));
      expect(bf.numPieces).toBe(numPieces);
    });

    it('rejects invalid piece counts', () => {
      expect(() => Bitfield.createEmpty(-1)).toThrow(RangeError);
      expect(() => Bitfield.createEmpty(1.5)).toThrow(RangeError);
    });
  });

  describe('bounds', () => {
    it('hasPiece returns false for out-of-range indices', () => {
      const bf = new Bitfield(Buffer.from([0xff, 0xff]), 10);
      expect(bf.hasPiece(9)).toBe(true);
      expect(bf.hasPiece(10)).toBe(false); // spare bit beyond numPieces
      expect(bf.hasPiece(16)).toBe(false); // beyond buffer
      expect(bf.hasPiece(-1)).toBe(false);
      expect(bf.hasPiece(1.5)).toBe(false);
      expect(bf.hasPiece(Number.NaN)).toBe(false);
    });

    it('setPiece throws for out-of-range indices without mutating', () => {
      const bf = Bitfield.createEmpty(10);
      expect(() => bf.setPiece(10)).toThrow(RangeError);
      expect(() => bf.setPiece(16)).toThrow(RangeError);
      expect(() => bf.setPiece(-1)).toThrow(RangeError);
      expect(() => bf.setPiece(2.5)).toThrow(RangeError);
      expect(bf.buffer).toEqual(Buffer.alloc(2));
    });

    it('rejects a piece count larger than the buffer', () => {
      expect(() => new Bitfield(Buffer.alloc(1), 9)).toThrow(/cannot hold 9 pieces/);
    });
  });

  describe('fromPayload', () => {
    it('accepts a correctly sized payload and copies it', () => {
      const payload = Buffer.from([0b11000000]);
      const bf = Bitfield.fromPayload(payload, 2);
      payload[0] = 0;
      expect(bf.hasPiece(0)).toBe(true);
      expect(bf.hasPiece(1)).toBe(true);
    });

    it('accepts a full final byte when numPieces is a multiple of 8', () => {
      const bf = Bitfield.fromPayload(Buffer.from([0xff, 0xff]), 16);
      expect(bf.hasPiece(15)).toBe(true);
    });

    it('rejects payloads of the wrong length', () => {
      expect(() => Bitfield.fromPayload(Buffer.alloc(1), 9)).toThrow(/expected 2 bytes/);
      expect(() => Bitfield.fromPayload(Buffer.alloc(3), 9)).toThrow(/expected 2 bytes/);
    });

    it('rejects payloads with spare bits set', () => {
      // 10 pieces -> bits 10..15 of the second byte are spare.
      expect(() => Bitfield.fromPayload(Buffer.from([0xff, 0b11100000]), 10)).toThrow(
        /spare bits/,
      );
      expect(() => Bitfield.fromPayload(Buffer.from([0xff, 0b00000001]), 10)).toThrow(
        /spare bits/,
      );
      expect(Bitfield.fromPayload(Buffer.from([0xff, 0b11000000]), 10).hasPiece(9)).toBe(true);
    });
  });
});
