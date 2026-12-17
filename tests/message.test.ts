import {
  DEFAULT_MAX_MESSAGE_SIZE,
  formatHave,
  formatPiece,
  formatRequest,
  FramedMessage,
  Message,
  MessageFramer,
  MessageId,
  parseHave,
  parsePiece,
  parseRequest,
  serializeKeepAlive,
  serializeMessage,
} from '../src/message';

/** Frames a single serialized message and returns it. */
function frameOne(buf: Buffer): FramedMessage {
  const messages = new MessageFramer().push(buf);
  expect(messages).toHaveLength(1);
  return messages[0] as FramedMessage;
}

function frameMessage(buf: Buffer): Message {
  const msg = frameOne(buf);
  if (msg === null) {
    throw new Error('expected a non-keep-alive message');
  }
  return msg;
}

describe('message serialization', () => {
  it('defines the standard message ids', () => {
    expect([
      MessageId.Choke,
      MessageId.Unchoke,
      MessageId.Interested,
      MessageId.NotInterested,
      MessageId.Have,
      MessageId.Bitfield,
      MessageId.Request,
      MessageId.Piece,
      MessageId.Cancel,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('serializes a payload-less message as <len=1><id>', () => {
    expect(serializeMessage(MessageId.Interested)).toEqual(Buffer.from([0, 0, 0, 1, 2]));
  });

  it('serializes a message with payload using a big-endian length prefix', () => {
    const payload = Buffer.from([0xaa, 0xbb, 0xcc]);
    expect(serializeMessage(MessageId.Bitfield, payload)).toEqual(
      Buffer.from([0, 0, 0, 4, 5, 0xaa, 0xbb, 0xcc]),
    );
  });

  it('serializes keep-alive as four zero bytes', () => {
    expect(serializeKeepAlive()).toEqual(Buffer.from([0, 0, 0, 0]));
  });

  it('rejects invalid message ids', () => {
    expect(() => serializeMessage(256 as MessageId)).toThrow(/message id/);
    expect(() => serializeMessage(-1 as MessageId)).toThrow(/message id/);
  });

  describe('Request', () => {
    it('formats exact bytes and round-trips', () => {
      const buf = formatRequest(1, 16384, 16384);
      expect(buf).toEqual(
        Buffer.from([0, 0, 0, 13, 6, 0, 0, 0, 1, 0, 0, 0x40, 0, 0, 0, 0x40, 0]),
      );
      expect(parseRequest(frameMessage(buf))).toEqual({ index: 1, begin: 16384, length: 16384 });
    });

    it('handles the full uint32 range and rejects out-of-range values', () => {
      expect(parseRequest(frameMessage(formatRequest(0xffffffff, 0, 1)))).toEqual({
        index: 0xffffffff,
        begin: 0,
        length: 1,
      });
      expect(() => formatRequest(-1, 0, 1)).toThrow(/index/);
      expect(() => formatRequest(0, 2 ** 32, 1)).toThrow(/begin/);
      expect(() => formatRequest(0, 0, 1.5)).toThrow(/length/);
    });

    it('rejects malformed payloads', () => {
      expect(() => parseRequest({ id: MessageId.Request, payload: Buffer.alloc(11) })).toThrow(
        /12 bytes/,
      );
    });
  });

  describe('Have', () => {
    it('formats exact bytes and round-trips', () => {
      const buf = formatHave(258);
      expect(buf).toEqual(Buffer.from([0, 0, 0, 5, 4, 0, 0, 1, 2]));
      expect(parseHave(frameMessage(buf))).toBe(258);
    });

    it('rejects malformed payloads and wrong message ids', () => {
      expect(() => parseHave({ id: MessageId.Have, payload: Buffer.alloc(3) })).toThrow(/4 bytes/);
      expect(() => parseHave({ id: MessageId.Have, payload: Buffer.alloc(5) })).toThrow(/4 bytes/);
      expect(() => parseHave({ id: MessageId.Piece, payload: Buffer.alloc(4) })).toThrow(
        /Expected Have/,
      );
      expect(() => formatHave(-1)).toThrow(/index/);
    });
  });

  describe('Piece', () => {
    it('round-trips index, begin, and block', () => {
      const block = Buffer.from('hello block');
      const parsed = parsePiece(frameMessage(formatPiece(7, 32768, block)));
      expect(parsed.index).toBe(7);
      expect(parsed.begin).toBe(32768);
      expect(parsed.block.equals(block)).toBe(true);
    });

    it('accepts an empty block', () => {
      expect(parsePiece({ id: MessageId.Piece, payload: Buffer.alloc(8) }).block).toHaveLength(0);
    });

    it('rejects payloads shorter than 8 bytes and wrong message ids', () => {
      expect(() => parsePiece({ id: MessageId.Piece, payload: Buffer.alloc(7) })).toThrow(
        /at least 8 bytes/,
      );
      expect(() => parsePiece({ id: MessageId.Have, payload: Buffer.alloc(8) })).toThrow(
        /Expected Piece/,
      );
    });
  });

  it('round-trips every payload-less message id through the framer', () => {
    for (const id of [
      MessageId.Choke,
      MessageId.Unchoke,
      MessageId.Interested,
      MessageId.NotInterested,
    ]) {
      const msg = frameMessage(serializeMessage(id));
      expect(msg.id).toBe(id);
      expect(msg.payload).toHaveLength(0);
    }
  });

  it('round-trips Bitfield and Cancel payloads through the framer', () => {
    const bitfield = frameMessage(serializeMessage(MessageId.Bitfield, Buffer.from([0b10100000])));
    expect(bitfield).toEqual({ id: MessageId.Bitfield, payload: Buffer.from([0b10100000]) });

    const cancelPayload = formatRequest(1, 2, 3).subarray(5);
    const cancel = frameMessage(serializeMessage(MessageId.Cancel, cancelPayload));
    expect(cancel).toEqual({ id: MessageId.Cancel, payload: cancelPayload });
  });
});

describe('MessageFramer', () => {
  const stream = Buffer.concat([
    serializeMessage(MessageId.Unchoke),
    serializeKeepAlive(),
    formatHave(3),
    formatPiece(0, 0, Buffer.alloc(100, 0xab)),
    serializeKeepAlive(),
    serializeMessage(MessageId.Bitfield, Buffer.from([0xff, 0x80])),
  ]);

  function expectStreamMessages(messages: FramedMessage[]): void {
    expect(messages).toHaveLength(6);
    expect(messages[0]).toEqual({ id: MessageId.Unchoke, payload: Buffer.alloc(0) });
    expect(messages[1]).toBeNull();
    expect(parseHave(messages[2] as Message)).toBe(3);
    const piece = parsePiece(messages[3] as Message);
    expect(piece.block.equals(Buffer.alloc(100, 0xab))).toBe(true);
    expect(messages[4]).toBeNull();
    expect(messages[5]).toEqual({ id: MessageId.Bitfield, payload: Buffer.from([0xff, 0x80]) });
  }

  it('parses multiple messages coalesced into one chunk', () => {
    const framer = new MessageFramer();
    expectStreamMessages(framer.push(stream));
    expect(framer.bufferedBytes).toBe(0);
  });

  it('parses messages delivered one byte at a time', () => {
    const framer = new MessageFramer();
    const messages: FramedMessage[] = [];
    for (let i = 0; i < stream.length; i += 1) {
      messages.push(...framer.push(stream.subarray(i, i + 1)));
    }
    expectStreamMessages(messages);
    expect(framer.bufferedBytes).toBe(0);
  });

  it('parses messages split at every possible chunk boundary', () => {
    for (let split = 0; split <= stream.length; split += 1) {
      const framer = new MessageFramer();
      const messages = [
        ...framer.push(stream.subarray(0, split)),
        ...framer.push(stream.subarray(split)),
      ];
      expectStreamMessages(messages);
    }
  });

  it('keeps partial frames buffered until complete', () => {
    const framer = new MessageFramer();
    const have = formatHave(9);
    expect(framer.push(have.subarray(0, 2))).toEqual([]);
    expect(framer.bufferedBytes).toBe(2);
    expect(framer.push(have.subarray(2, 6))).toEqual([]);
    expect(framer.bufferedBytes).toBe(6);
    const [msg] = framer.push(have.subarray(6));
    expect(parseHave(msg as Message)).toBe(9);
    expect(framer.bufferedBytes).toBe(0);
  });

  it('ignores empty chunks', () => {
    const framer = new MessageFramer();
    expect(framer.push(Buffer.alloc(0))).toEqual([]);
  });

  it('passes through unknown message ids', () => {
    const msg = frameMessage(Buffer.from([0, 0, 0, 3, 20, 0x01, 0x02]));
    expect(msg).toEqual({ id: 20, payload: Buffer.from([0x01, 0x02]) });
  });

  it('accepts a frame exactly at the maximum size', () => {
    const framer = new MessageFramer(16);
    const [msg] = framer.push(serializeMessage(MessageId.Bitfield, Buffer.alloc(15)));
    expect(msg?.payload).toHaveLength(15);
  });

  it('rejects absurd lengths and refuses further use', () => {
    const framer = new MessageFramer(16);
    expect(() => framer.push(Buffer.from([0, 0, 0, 17]))).toThrow(/exceeds maximum/);
    expect(() => framer.push(serializeKeepAlive())).toThrow(/after a framing error/);

    expect(() => new MessageFramer().push(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow(
      new RegExp(`maximum of ${DEFAULT_MAX_MESSAGE_SIZE}`),
    );
  });

  it('joins a payload split across chunks without including later bytes', () => {
    const framer = new MessageFramer();
    const bitfield = serializeMessage(MessageId.Bitfield, Buffer.from([1, 2, 3]));
    expect(framer.push(bitfield.subarray(0, 7))).toEqual([]);
    const messages = framer.push(Buffer.concat([bitfield.subarray(7), formatHave(1)]));
    expect(messages).toHaveLength(2);
    expect(messages[0]?.payload).toEqual(Buffer.from([1, 2, 3]));
    expect(parseHave(messages[1] as Message)).toBe(1);
  });

  it('reassembles a large message delivered byte-by-byte in linear time', () => {
    const framer = new MessageFramer();
    const block = Buffer.alloc(16384, 0x5a);
    const wire = formatPiece(4, 0, block);
    const messages: FramedMessage[] = [];
    const start = process.hrtime.bigint();
    for (let i = 0; i < wire.length; i += 1) {
      messages.push(...framer.push(wire.subarray(i, i + 1)));
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    expect(messages).toHaveLength(1);
    expect(parsePiece(messages[0] as Message).block.equals(block)).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
