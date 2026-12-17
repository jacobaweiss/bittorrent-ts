/**
 * Tracks which pieces a peer (or we) have, one bit per piece.
 *
 * BitTorrent uses MSB-first ordering: piece 0 is the high bit (0x80) of
 * byte 0, piece 7 is the low bit (0x01) of byte 0, piece 8 is 0x80 of byte 1.
 * Spare bits in the final byte must be zero.
 */
export class Bitfield {
  private readonly bits: Buffer;

  /**
   * @param buffer Raw bitfield bytes. Not copied: later writes are visible to
   *   both. Use `fromPayload` for untrusted wire data.
   * @param numPieces Number of valid pieces; defaults to every bit in `buffer`.
   */
  constructor(
    buffer: Buffer,
    readonly numPieces: number = buffer.length * 8,
  ) {
    assertPieceCount(numPieces);
    if (numPieces > buffer.length * 8) {
      throw new RangeError(
        `Bitfield of ${buffer.length} bytes cannot hold ${numPieces} pieces`,
      );
    }
    this.bits = buffer;
  }

  /** Creates an all-zero bitfield of `ceil(numPieces / 8)` bytes. */
  static createEmpty(numPieces: number): Bitfield {
    assertPieceCount(numPieces);
    return new Bitfield(Buffer.alloc(byteLength(numPieces)), numPieces);
  }

  /**
   * Validates and copies a peer's `Bitfield` message payload. Per BEP 3 the
   * payload must be exactly `ceil(numPieces / 8)` bytes with spare bits clear;
   * peers violating this should be disconnected.
   */
  static fromPayload(payload: Buffer, numPieces: number): Bitfield {
    assertPieceCount(numPieces);
    const expected = byteLength(numPieces);
    if (payload.length !== expected) {
      throw new Error(
        `Invalid bitfield length: expected ${expected} bytes for ${numPieces} pieces, got ${payload.length}`,
      );
    }
    const spareBits = expected * 8 - numPieces;
    if (spareBits > 0) {
      const spareMask = (1 << spareBits) - 1;
      if (((payload[expected - 1] as number) & spareMask) !== 0) {
        throw new Error('Invalid bitfield: spare bits after the last piece are set');
      }
    }
    return new Bitfield(Buffer.from(payload), numPieces);
  }

  /** Raw bytes (shared, not copied), e.g. to send our own `Bitfield` message. */
  get buffer(): Buffer {
    return this.bits;
  }

  /** Returns whether `index` is set; out-of-range indices return `false`. */
  hasPiece(index: number): boolean {
    if (!this.inRange(index)) {
      return false;
    }
    return ((this.bits[Math.floor(index / 8)] as number) & mask(index)) !== 0;
  }

  /** Marks `index` as present. Throws `RangeError` for out-of-range indices. */
  setPiece(index: number): void {
    if (!this.inRange(index)) {
      throw new RangeError(
        `Piece index ${index} out of range for bitfield of ${this.numPieces} pieces`,
      );
    }
    const byteIndex = Math.floor(index / 8);
    this.bits[byteIndex] = (this.bits[byteIndex] as number) | mask(index);
  }

  private inRange(index: number): boolean {
    return Number.isInteger(index) && index >= 0 && index < this.numPieces;
  }
}

function byteLength(numPieces: number): number {
  return Math.ceil(numPieces / 8);
}

function mask(index: number): number {
  return 1 << (7 - (index % 8));
}

function assertPieceCount(numPieces: number): void {
  if (!Number.isInteger(numPieces) || numPieces < 0) {
    throw new RangeError(`Invalid piece count: ${numPieces}`);
  }
}
