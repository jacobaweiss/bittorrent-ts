import * as net from 'net';
import { AddressInfo } from 'net';
import { Bitfield } from '../src/bitfield';
import {
  formatHave,
  FramedMessage,
  Message,
  MessageFramer,
  MessageId,
  parseRequest,
  serializeKeepAlive,
  serializeMessage,
} from '../src/message';
import {
  extensionReserved,
  HANDSHAKE_LENGTH,
  parseHandshake,
  PeerConnection,
  PeerConnectionOptions,
  PROTOCOL_STRING,
  SelfConnectionError,
  serializeHandshake,
} from '../src/peer';

const INFO_HASH = Buffer.from('00112233445566778899aabbccddeeff0080feff', 'hex');
const CLIENT_ID = Buffer.from('-BT0001-clientclient', 'ascii');
const REMOTE_ID = Buffer.from('-MK0001-remoteremote', 'ascii');
const NUM_PIECES = 10;

describe('handshake serialization', () => {
  it('produces the exact 68-byte layout', () => {
    const buf = serializeHandshake(INFO_HASH, CLIENT_ID);
    expect(buf).toHaveLength(68);
    expect(HANDSHAKE_LENGTH).toBe(68);
    expect(buf[0]).toBe(19);
    expect(buf.toString('ascii', 1, 20)).toBe(PROTOCOL_STRING);
    expect(buf.subarray(20, 28)).toEqual(Buffer.alloc(8));
    expect(buf.subarray(28, 48)).toEqual(INFO_HASH);
    expect(buf.subarray(48, 68)).toEqual(CLIENT_ID);
  });

  it('round-trips through parseHandshake', () => {
    const parsed = parseHandshake(serializeHandshake(INFO_HASH, CLIENT_ID));
    expect(parsed).toEqual({ reserved: Buffer.alloc(8), infoHash: INFO_HASH, peerId: CLIENT_ID });
  });

  it('preserves reserved extension bits', () => {
    const buf = serializeHandshake(INFO_HASH, CLIENT_ID);
    buf[25] = 0x10; // extension protocol bit
    expect(parseHandshake(buf).reserved[5]).toBe(0x10);
  });

  it('rejects wrong lengths, protocol length, and protocol string', () => {
    const good = serializeHandshake(INFO_HASH, CLIENT_ID);
    expect(() => parseHandshake(good.subarray(0, 67))).toThrow(/expected 68 bytes/);

    const badLen = Buffer.from(good);
    badLen[0] = 18;
    expect(() => parseHandshake(badLen)).toThrow(/protocol string length 18/);

    const badStr = Buffer.from(good);
    badStr.write('BitTorrent protocoL', 1, 'ascii');
    expect(() => parseHandshake(badStr)).toThrow(/unexpected protocol string/);
  });

  it('rejects info_hash or peer_id of the wrong size', () => {
    expect(() => serializeHandshake(Buffer.alloc(19), CLIENT_ID)).toThrow(/infoHash/);
    expect(() => serializeHandshake(INFO_HASH, Buffer.alloc(21))).toThrow(/peerId/);
  });
});

describe('PeerConnection', () => {
  const servers: net.Server[] = [];
  const serverSockets: net.Socket[] = [];
  const connections: PeerConnection[] = [];

  /**
   * Starts a mock peer. `onConnection` receives the server-side socket and the
   * 68-byte handshake our client sent; any bytes after it are fed to `onMessage`.
   */
  async function startMockPeer(
    onConnection: (socket: net.Socket, clientHandshake: Buffer) => void,
    onMessage?: (msg: FramedMessage, socket: net.Socket) => void,
  ): Promise<number> {
    const server = net.createServer((socket) => {
      serverSockets.push(socket);
      socket.on('error', () => undefined);
      let buf = Buffer.alloc(0);
      let handshaken = false;
      const framer = new MessageFramer();
      socket.on('data', (chunk: Buffer) => {
        if (handshaken) {
          framer.push(chunk).forEach((m) => onMessage?.(m, socket));
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= HANDSHAKE_LENGTH) {
          handshaken = true;
          onConnection(socket, buf.subarray(0, HANDSHAKE_LENGTH));
          const rest = buf.subarray(HANDSHAKE_LENGTH);
          if (rest.length > 0) {
            framer.push(rest).forEach((m) => onMessage?.(m, socket));
          }
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  async function connect(
    port: number,
    overrides: Partial<PeerConnectionOptions> = {},
  ): Promise<PeerConnection> {
    const conn = await PeerConnection.connect({
      host: '127.0.0.1',
      port,
      infoHash: INFO_HASH,
      peerId: CLIENT_ID,
      numPieces: NUM_PIECES,
      ...overrides,
    });
    connections.push(conn);
    return conn;
  }

  const remoteHandshake = (infoHash = INFO_HASH): Buffer => serializeHandshake(infoHash, REMOTE_ID);

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((c) => c.close()));
    serverSockets.splice(0).forEach((s) => s.destroy());
    await Promise.all(
      servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
  });

  it('exchanges handshakes and exposes the remote peer id and initial state', async () => {
    let seenHandshake: Buffer | undefined;
    const port = await startMockPeer((socket, hs) => {
      seenHandshake = hs;
      socket.write(remoteHandshake());
    });

    const conn = await connect(port);

    expect(seenHandshake).toEqual(serializeHandshake(INFO_HASH, CLIENT_ID, extensionReserved()));
    expect(conn.supportsExtensions).toBe(false);
    expect(conn.remotePeerId).toEqual(REMOTE_ID);
    expect(conn.choked).toBe(true);
    expect(conn.interested).toBe(false);
    expect(conn.bitfield.numPieces).toBe(NUM_PIECES);
    expect(conn.isClosed).toBe(false);
  });

  it('parses a Bitfield and Unchoke bundled in the same TCP write as the handshake', async () => {
    const port = await startMockPeer((socket) => {
      socket.write(
        Buffer.concat([
          remoteHandshake(),
          serializeMessage(MessageId.Bitfield, Buffer.from([0b10100000, 0b01000000])),
          serializeMessage(MessageId.Unchoke),
        ]),
      );
    });

    const conn = await connect(port);

    const bitfieldMsg = await conn.readMessage(1000);
    expect(bitfieldMsg?.id).toBe(MessageId.Bitfield);
    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Unchoke);
    expect([0, 1, 2, 9].map((i) => conn.bitfield.hasPiece(i))).toEqual([true, false, true, true]);
    expect(conn.choked).toBe(false);
  });

  it('handles a handshake that arrives one byte at a time', async () => {
    const port = await startMockPeer((socket) => {
      const hs = remoteHandshake();
      for (let i = 0; i < hs.length; i += 1) {
        socket.write(hs.subarray(i, i + 1));
      }
    });
    const conn = await connect(port);
    expect(conn.remotePeerId).toEqual(REMOTE_ID);
  });

  it('rejects a mismatched info_hash and closes the socket', async () => {
    let serverSocket: net.Socket | undefined;
    const port = await startMockPeer((socket) => {
      serverSocket = socket;
      socket.write(remoteHandshake(Buffer.alloc(20, 0xee)));
    });

    await expect(connect(port)).rejects.toThrow(/info_hash mismatch/);
    await new Promise<void>((resolve) => {
      if (serverSocket?.closed) resolve();
      else serverSocket?.once('close', () => resolve());
    });
  });

  it('rejects an invalid protocol string', async () => {
    const port = await startMockPeer((socket) => {
      const hs = remoteHandshake();
      hs.write('NotTorrent protocol', 1, 'ascii');
      socket.write(hs);
    });
    await expect(connect(port)).rejects.toThrow(/unexpected protocol string/);
  });

  it('fails fast on a wrong protocol string length', async () => {
    const port = await startMockPeer((socket) => socket.write(Buffer.from([18])));
    await expect(connect(port, { handshakeTimeoutMs: 5000 })).rejects.toThrow(
      /protocol string length 18/,
    );
  });

  it('times out when the peer never sends a handshake', async () => {
    const port = await startMockPeer(() => undefined);
    await expect(connect(port, { handshakeTimeoutMs: 100 })).rejects.toThrow(/timed out after 100ms/);
  });

  it('rejects when the peer closes during the handshake', async () => {
    const port = await startMockPeer((socket) => socket.end(remoteHandshake().subarray(0, 30)));
    await expect(connect(port)).rejects.toThrow(/closed the connection during the handshake/);
  });

  it('rejects when the connection is refused', async () => {
    const port = await startMockPeer(() => undefined);
    const server = servers.pop() as net.Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(connect(port)).rejects.toThrow(/failed: .*ECONNREFUSED/);
  });

  it('rejects when aborted during the handshake', async () => {
    const port = await startMockPeer(() => undefined);
    const controller = new AbortController();
    const pending = connect(port, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it('tracks Choke/Unchoke and updates the bitfield on Have', async () => {
    let peer: net.Socket | undefined;
    const port = await startMockPeer((socket) => {
      peer = socket;
      socket.write(remoteHandshake());
    });
    const conn = await connect(port);

    peer?.write(Buffer.concat([serializeMessage(MessageId.Unchoke), formatHave(4)]));
    await conn.readMessage(1000);
    expect(conn.choked).toBe(false);
    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Have);
    expect(conn.bitfield.hasPiece(4)).toBe(true);

    peer?.write(serializeMessage(MessageId.Choke));
    await conn.readMessage(1000);
    expect(conn.choked).toBe(true);
  });

  it('returns keep-alives as null', async () => {
    const port = await startMockPeer((socket) => {
      socket.write(Buffer.concat([remoteHandshake(), serializeKeepAlive()]));
    });
    const conn = await connect(port);
    await expect(conn.readMessage(1000)).resolves.toBeNull();
  });

  it.each([
    ['an out-of-range Have', formatHave(NUM_PIECES), /piece 10/],
    ['a wrong-length Bitfield', serializeMessage(MessageId.Bitfield, Buffer.alloc(3)), /bitfield length/],
    [
      'a Bitfield with spare bits set',
      serializeMessage(MessageId.Bitfield, Buffer.from([0, 0b00100000])),
      /spare bits/,
    ],
    ['an oversized frame', Buffer.from([0x7f, 0, 0, 0]), /exceeds maximum/],
  ])('closes the connection on %s', async (_name, bytes, pattern) => {
    const port = await startMockPeer((socket) => {
      socket.write(Buffer.concat([remoteHandshake(), bytes]));
    });
    const conn = await connect(port);
    await expect(conn.readMessage(1000)).rejects.toThrow(pattern);
    expect(conn.isClosed).toBe(true);
  });

  it('sends Interested, Unchoke, Have, Request, and keep-alive messages', async () => {
    const received: FramedMessage[] = [];
    let gotAll: () => void = () => undefined;
    const allReceived = new Promise<void>((resolve) => (gotAll = resolve));
    const port = await startMockPeer(
      (socket) => socket.write(remoteHandshake()),
      (msg) => {
        received.push(msg);
        if (received.length === 5) gotAll();
      },
    );
    const conn = await connect(port);

    await conn.sendInterested();
    expect(conn.interested).toBe(true);
    await conn.sendUnchoke();
    await conn.sendHave(3);
    await conn.sendRequest(2, 16384, 16384);
    await conn.sendKeepAlive();
    await allReceived;

    expect(received.map((m) => m?.id ?? null)).toEqual([
      MessageId.Interested,
      MessageId.Unchoke,
      MessageId.Have,
      MessageId.Request,
      null,
    ]);
    expect(parseRequest(received[3] as Message)).toEqual({ index: 2, begin: 16384, length: 16384 });
  });

  it('times out a read without closing the connection', async () => {
    let peer: net.Socket | undefined;
    const port = await startMockPeer((socket) => {
      peer = socket;
      socket.write(remoteHandshake());
    });
    const conn = await connect(port);

    await expect(conn.readMessage(50)).rejects.toThrow(/Timed out after 50ms/);
    expect(conn.isClosed).toBe(false);

    peer?.write(serializeMessage(MessageId.Unchoke));
    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Unchoke);
  });

  it('delivers queued messages before reporting a premature EOF', async () => {
    const port = await startMockPeer((socket) => {
      socket.end(Buffer.concat([remoteHandshake(), formatHave(1), serializeMessage(MessageId.Unchoke)]));
    });
    const conn = await connect(port);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Have);
    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Unchoke);
    await expect(conn.readMessage(1000)).rejects.toThrow(/closed the connection/);
    await expect(conn.sendInterested()).rejects.toThrow(/closed the connection/);
  });

  it('close() rejects pending reads, ends the peer socket, and is idempotent', async () => {
    let peer: net.Socket | undefined;
    const port = await startMockPeer((socket) => {
      peer = socket;
      socket.write(remoteHandshake());
    });
    const conn = await connect(port);
    const peerClosed = new Promise<void>((resolve) => peer?.once('close', () => resolve()));

    const pending = conn.readMessage();
    await conn.close();
    await expect(pending).rejects.toThrow(/Peer connection closed/);
    await peerClosed;
    await conn.close();
    expect(conn.isClosed).toBe(true);
  });

  it('closes when the abort signal fires after connecting', async () => {
    const port = await startMockPeer((socket) => socket.write(remoteHandshake()));
    const controller = new AbortController();
    const conn = await connect(port, { signal: controller.signal });
    const pending = conn.readMessage();
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(conn.isClosed).toBe(true);
  });

  it('applies backpressure without losing messages from a fast peer', async () => {
    // ~450 KB: arrives as many TCP chunks, so reading pauses and resumes repeatedly.
    const count = 50_000;
    const port = await startMockPeer((socket) => {
      const haves = Array.from({ length: count }, (_, i) => formatHave(i % NUM_PIECES));
      socket.write(Buffer.concat([remoteHandshake(), ...haves, serializeMessage(MessageId.Unchoke)]));
    });
    const conn = await connect(port);
    await new Promise((resolve) => setTimeout(resolve, 50));

    let haves = 0;
    for (let i = 0; i < count; i += 1) {
      if ((await conn.readMessage(1000))?.id === MessageId.Have) haves += 1;
    }
    expect(haves).toBe(count);
    expect((await conn.readMessage(1000))?.id).toBe(MessageId.Unchoke);
    expect(conn.bitfield).toEqual(Bitfield.fromPayload(Buffer.from([0xff, 0xc0]), NUM_PIECES));
  });

  it('notices when the peer supports extensions', async () => {
    const port = await startMockPeer((socket) =>
      socket.write(serializeHandshake(INFO_HASH, REMOTE_ID, extensionReserved())),
    );
    expect((await connect(port)).supportsExtensions).toBe(true);
  });

  it('refuses to talk to itself', async () => {
    const port = await startMockPeer((socket) => socket.write(serializeHandshake(INFO_HASH, CLIENT_ID)));
    await expect(connect(port)).rejects.toThrow(SelfConnectionError);
  });

  it('passes unknown message ids through without failing', async () => {
    const port = await startMockPeer((socket) =>
      socket.write(Buffer.concat([remoteHandshake(), serializeMessage(MessageId.Port, Buffer.from([0x1a, 0xe1])), serializeMessage(99)])),
    );
    const conn = await connect(port);
    await expect(conn.readMessage()).resolves.toMatchObject({ id: 9 });
    await expect(conn.readMessage()).resolves.toMatchObject({ id: 99 });
    expect(conn.isClosed).toBe(false);
  });

  describe('keep-alives (fake timers)', () => {
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    afterEach(() => jest.useRealTimers());

    async function connectWithFakeTimers(onMessage?: (m: FramedMessage) => void) {
      const sockets: net.Socket[] = [];
      const port = await startMockPeer((socket) => {
        sockets.push(socket);
        socket.write(remoteHandshake());
      }, onMessage);
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const conn = await connect(port);
      return { conn, socket: sockets[0] as net.Socket };
    }

    it('sends a keep-alive after 90 s without sending anything, and again every 90 s', async () => {
      const received: FramedMessage[] = [];
      const { conn, socket } = await connectWithFakeTimers((m) => received.push(m));

      jest.advanceTimersByTime(60_000);
      await conn.sendInterested(); // restarts the 90 s
      jest.advanceTimersByTime(89_000);
      await settle();
      expect(received).toEqual([expect.objectContaining({ id: MessageId.Interested })]);
      jest.advanceTimersByTime(1_000);
      await settle();
      expect(received.at(-1)).toBeNull();
      expect(received).toHaveLength(2);

      socket.write(serializeKeepAlive()); // the peer is alive too
      await settle();
      jest.advanceTimersByTime(90_000);
      await settle();
      expect(received).toHaveLength(3);
      expect(conn.isClosed).toBe(false);
    });

    it('drops a peer that sends nothing for 3 minutes; a keep-alive counts as something', async () => {
      const { conn, socket } = await connectWithFakeTimers();
      jest.advanceTimersByTime(170_000);
      socket.write(serializeKeepAlive());
      await expect(conn.readMessage()).resolves.toBeNull();
      jest.advanceTimersByTime(179_000);
      expect(conn.isClosed).toBe(false);
      jest.advanceTimersByTime(1_000);
      expect(conn.isClosed).toBe(true);
      await expect(conn.readMessage()).rejects.toThrow(/sent nothing for 180000ms/);
    });
  });
});
