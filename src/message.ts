/**
 * BitTorrent Peer Wire Protocol messages (BEP 3).
 *
 * After the handshake every message is framed as:
 *   <4-byte big-endian length><1-byte id><payload>
 * where `length = 1 + payload.length`. A length of 0 is a keep-alive with no
 * id or payload.
 */

export enum MessageId {
  Choke = 0,
  Unchoke = 1,
  Interested = 2,
  NotInterested = 3,
  Have = 4,
  Bitfield = 5,
  Request = 6,
  Piece = 7,
  Cancel = 8,
  /** DHT port (BEP 5). Ignored. */
  Port = 9,
  /** Extension protocol (BEP 10). */
  Extended = 20,
}

export interface Message {
  /** Message id. Unknown ids (e.g. extensions) are passed through as numbers. */
  id: MessageId | number;
  payload: Buffer;
}

/** A framed message, or `null` for a keep-alive. */
export type FramedMessage = Message | null;

export interface PieceBlock {
  index: number;
  begin: number;
  block: Buffer;
}

export interface BlockRequest {
  index: number;
  begin: number;
  length: number;
}

const LENGTH_PREFIX_BYTES = 4;
const UINT32_MAX = 0xffffffff;

/**
 * Largest frame (`length` field) accepted by default: comfortably above a
 * 16 KiB `Piece` message and the `Bitfield` of very large torrents, while
 * stopping a misbehaving peer from making us buffer gigabytes.
 */
export const DEFAULT_MAX_MESSAGE_SIZE = 1024 * 1024;

function assertUInt32(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new RangeError(`Invalid "${name}": must be an unsigned 32-bit integer, got ${value}`);
  }
}

function assertMessageId(msg: Message, expected: MessageId): void {
  if (msg.id !== expected) {
    throw new Error(
      `Expected ${MessageId[expected]} (${expected}) message, got id ${msg.id}`,
    );
  }
}

/** Serializes a message with the given id and optional payload. */
export function serializeMessage(id: MessageId, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!Number.isInteger(id) || id < 0 || id > 0xff) {
    throw new RangeError(`Invalid message id: ${id}`);
  }
  const buf = Buffer.alloc(LENGTH_PREFIX_BYTES + 1 + payload.length);
  buf.writeUInt32BE(1 + payload.length, 0);
  buf.writeUInt8(id, LENGTH_PREFIX_BYTES);
  payload.copy(buf, LENGTH_PREFIX_BYTES + 1);
  return buf;
}

/** Serializes a keep-alive (`<0x00 0x00 0x00 0x00>`). */
export function serializeKeepAlive(): Buffer {
  return Buffer.alloc(LENGTH_PREFIX_BYTES);
}

function formatBlockMessage(id: MessageId, index: number, begin: number, length: number): Buffer {
  assertUInt32(index, 'index');
  assertUInt32(begin, 'begin');
  assertUInt32(length, 'length');
  const payload = Buffer.alloc(12);
  payload.writeUInt32BE(index, 0);
  payload.writeUInt32BE(begin, 4);
  payload.writeUInt32BE(length, 8);
  return serializeMessage(id, payload);
}

/** Serializes a `Request` message (12-byte payload: index, begin, length). */
export function formatRequest(index: number, begin: number, length: number): Buffer {
  return formatBlockMessage(MessageId.Request, index, begin, length);
}

/** Serializes a `Cancel` message: the same payload as the `Request` it withdraws. */
export function formatCancel(index: number, begin: number, length: number): Buffer {
  return formatBlockMessage(MessageId.Cancel, index, begin, length);
}

/** Serializes an extension-protocol message: a 1-byte extended id, then its payload. */
export function formatExtended(extendedId: number, payload: Buffer): Buffer {
  return serializeMessage(MessageId.Extended, Buffer.concat([Buffer.from([extendedId]), payload]));
}

/** Serializes a `Have` message (4-byte payload: piece index). */
export function formatHave(index: number): Buffer {
  assertUInt32(index, 'index');
  const payload = Buffer.alloc(4);
  payload.writeUInt32BE(index, 0);
  return serializeMessage(MessageId.Have, payload);
}

/** Parses a `Have` message's piece index. */
export function parseHave(msg: Message): number {
  assertMessageId(msg, MessageId.Have);
  if (msg.payload.length !== 4) {
    throw new Error(`Invalid Have payload: expected 4 bytes, got ${msg.payload.length}`);
  }
  return msg.payload.readUInt32BE(0);
}

/** Parses a `Request` message's `{ index, begin, length }`. */
export function parseRequest(msg: Message): BlockRequest {
  assertMessageId(msg, MessageId.Request);
  if (msg.payload.length !== 12) {
    throw new Error(`Invalid Request payload: expected 12 bytes, got ${msg.payload.length}`);
  }
  return {
    index: msg.payload.readUInt32BE(0),
    begin: msg.payload.readUInt32BE(4),
    length: msg.payload.readUInt32BE(8),
  };
}

/** Serializes a `Piece` message carrying one block. */
export function formatPiece(index: number, begin: number, block: Buffer): Buffer {
  assertUInt32(index, 'index');
  assertUInt32(begin, 'begin');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(index, 0);
  header.writeUInt32BE(begin, 4);
  return serializeMessage(MessageId.Piece, Buffer.concat([header, block]));
}

/** Parses a `Piece` message's `{ index, begin, block }`. */
export function parsePiece(msg: Message): PieceBlock {
  assertMessageId(msg, MessageId.Piece);
  if (msg.payload.length < 8) {
    throw new Error(`Invalid Piece payload: expected at least 8 bytes, got ${msg.payload.length}`);
  }
  return {
    index: msg.payload.readUInt32BE(0),
    begin: msg.payload.readUInt32BE(4),
    block: msg.payload.subarray(8),
  };
}

/**
 * Reassembles complete messages from arbitrary TCP chunks. Feed every
 * `'data'` chunk to `push()`; it returns all messages completed so far
 * (`null` entries are keep-alives). Partial frames stay buffered.
 *
 * Chunks are kept in a list and only joined when a frame spans several of
 * them, so byte-at-a-time delivery stays linear.
 *
 * Returned payloads may share memory with the pushed chunks (no copy is made
 * when a frame fits in one chunk). Don't reuse or mutate a chunk after pushing
 * it; socket `'data'` buffers are never reused, so this is safe for TCP input.
 */
export class MessageFramer {
  private chunks: Buffer[] = [];
  private buffered = 0;
  /** Length of the frame body currently being awaited, once its prefix is read. */
  private expectedLength: number | undefined;
  private failed = false;

  constructor(private readonly maxMessageSize = DEFAULT_MAX_MESSAGE_SIZE) {
    assertUInt32(maxMessageSize, 'maxMessageSize');
  }

  /** Bytes received but not yet returned as a complete message. */
  get bufferedBytes(): number {
    return this.buffered + (this.expectedLength === undefined ? 0 : LENGTH_PREFIX_BYTES);
  }

  push(chunk: Buffer): FramedMessage[] {
    if (this.failed) {
      throw new Error('MessageFramer cannot be used after a framing error');
    }
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
    }

    const messages: FramedMessage[] = [];
    for (;;) {
      if (this.expectedLength === undefined) {
        if (this.buffered < LENGTH_PREFIX_BYTES) {
          break;
        }
        const length = this.take(LENGTH_PREFIX_BYTES).readUInt32BE(0);
        if (length > this.maxMessageSize) {
          this.failed = true;
          throw new Error(
            `Message length ${length} exceeds maximum of ${this.maxMessageSize} bytes`,
          );
        }
        this.expectedLength = length;
      }

      if (this.buffered < this.expectedLength) {
        break;
      }
      const body = this.take(this.expectedLength);
      this.expectedLength = undefined;

      // `body[0]` exists whenever the frame is non-empty.
      messages.push(
        body.length === 0 ? null : { id: body[0] as number, payload: body.subarray(1) },
      );
    }
    return messages;
  }

  /** Removes and returns exactly `n` buffered bytes (caller ensures availability). */
  private take(n: number): Buffer {
    this.buffered -= n;
    const first = this.chunks[0];
    if (n === 0) {
      return Buffer.alloc(0);
    }
    if (first !== undefined && first.length >= n) {
      if (first.length === n) {
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(n);
      }
      return first.subarray(0, n);
    }

    // Frame spans several chunks: copy them out, then drop the consumed
    // chunks with a single splice (repeated shift() would be O(n^2)).
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    let consumed = 0;
    while (filled < n) {
      const chunk = this.chunks[consumed] as Buffer;
      const needed = n - filled;
      if (chunk.length <= needed) {
        chunk.copy(out, filled);
        filled += chunk.length;
        consumed += 1;
      } else {
        chunk.copy(out, filled, 0, needed);
        filled += needed;
        this.chunks[consumed] = chunk.subarray(needed);
      }
    }
    this.chunks.splice(0, consumed);
    return out;
  }
}
