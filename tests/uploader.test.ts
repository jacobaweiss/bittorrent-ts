/** Choosing whom to upload to, and answering requests (Story 27). */
import { MessageId } from '../src/message';
import { MAX_REQUEST_LENGTH, RateLimiter, Uploader, UploaderOptions, UploadPeer } from '../src/uploader';

const PIECE = 256 * 1024;
const BLOCK = 16384;
const RECHOKE = 10_000;

/** Records what is sent to a peer, as `name` or `name:arguments`. */
class FakeConnection {
  readonly sent: string[] = [];
  private note(entry: string): Promise<void> {
    this.sent.push(entry);
    return Promise.resolve();
  }
  sendBitfield = (bits: Buffer) => this.note(`bitfield:${bits.toString('hex')}`);
  sendHave = (index: number) => this.note(`have:${index}`);
  sendChoke = () => this.note('choke');
  sendUnchoke = () => this.note('unchoke');
  sendBlock = (index: number, begin: number, block: Buffer) => this.note(`block:${index}:${begin}:${block.length}`);
  get blocks(): string[] {
    return this.sent.filter((s) => s.startsWith('block:'));
  }
  get unchoked(): boolean {
    return this.sent.lastIndexOf('unchoke') > this.sent.lastIndexOf('choke');
  }
}

const uploaders: Uploader[] = [];
afterEach(() => {
  uploaders.splice(0).forEach((u) => u.close());
  jest.useRealTimers();
});

function setup(options: Partial<UploaderOptions> = {}) {
  const reads: number[][] = [];
  const uploader = new Uploader({
    totalLength: PIECE * 10 + 100, // piece 10 has 100 bytes
    pieceLength: PIECE,
    have: [0, 1, 10],
    read: async (index, begin, length) => {
      reads.push([index, begin, length]);
      return Buffer.alloc(length);
    },
    isSeeding: () => false,
    ...options,
  });
  uploaders.push(uploader);
  const connect = () => {
    const conn = new FakeConnection();
    return { conn, peer: uploader.add(conn) };
  };
  return { uploader, reads, connect };
}

const numbers = (id: number) => (...values: number[]) => {
  const payload = Buffer.alloc(12);
  values.forEach((v, i) => payload.writeUInt32BE(v, i * 4));
  return { id, payload };
};
const request = numbers(MessageId.Request);
const cancel = numbers(MessageId.Cancel);
const interested = { id: MessageId.Interested, payload: Buffer.alloc(0) };
const notInterested = { id: MessageId.NotInterested, payload: Buffer.alloc(0) };
const settle = async () => {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
};

describe('telling peers what we have', () => {
  it('sends a Bitfield first, then a Have for every new piece', () => {
    const { uploader, connect } = setup();
    const { conn } = connect();
    uploader.addPiece(2);
    expect(conn.sent).toEqual(['bitfield:c020', 'have:2']);
    expect(connect().conn.sent).toEqual(['bitfield:e020']);
  });

  it('sends no Bitfield while we have nothing', () => {
    expect(setup({ have: [] }).connect().conn.sent).toEqual([]);
  });
});

describe('answering requests', () => {
  it('serves an unchoked peer, also a short last piece and the largest block allowed', async () => {
    const uploaded: number[] = [];
    const { connect } = setup({ onUpload: (n) => uploaded.push(n) });
    const { conn, peer } = connect();
    peer.handle(interested);
    peer.handle(request(1, BLOCK, BLOCK));
    peer.handle(request(10, 0, 100));
    peer.handle(request(0, 0, MAX_REQUEST_LENGTH));
    await settle();
    expect(conn.blocks).toEqual([`block:1:${BLOCK}:${BLOCK}`, 'block:10:0:100', `block:0:0:${MAX_REQUEST_LENGTH}`]);
    expect(uploaded).toEqual([BLOCK, 100, MAX_REQUEST_LENGTH]);
    expect(peer.lastSentAt).toBeGreaterThan(0);
  });

  it('refuses bad requests without reading from disk', async () => {
    const { reads, connect } = setup();
    const { conn, peer } = connect();
    peer.handle(request(0, 0, BLOCK)); // still choked
    peer.handle(interested);
    for (const bad of [
      request(0, 0, MAX_REQUEST_LENGTH + 1),
      request(0, 0, 0),
      request(0, PIECE - BLOCK + 1, BLOCK), // past the end of the piece
      request(10, 0, 101), // past the end of the torrent
      request(5, 0, BLOCK), // a piece we don't have
      request(11, 0, 1), // no such piece
      request(0xffffffff, 0xffffffff, BLOCK),
    ]) {
      peer.handle(bad);
    }
    await settle();
    expect(reads).toEqual([]);
    expect(conn.blocks).toEqual([]);
    // Garbage is a protocol error, which ends the session.
    expect(() => peer.handle({ id: MessageId.Request, payload: Buffer.alloc(5) })).toThrow();
  });

  it('honors Cancel, drops everything on Choke, and ignores duplicates', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { connect } = setup({ read: async (_i, _b, length) => gate.then(() => Buffer.alloc(length)) });
    const a = connect();
    const b = connect();
    for (const { peer } of [a, b]) {
      peer.handle(interested);
      for (const n of [0, 1, 1, 2, 3]) peer.handle(request(0, n * BLOCK, BLOCK));
    }
    a.peer.handle(cancel(0, 0, BLOCK)); // already being read
    a.peer.handle(cancel(0, 2 * BLOCK, BLOCK));
    a.peer.handle(cancel(0, 9 * BLOCK, BLOCK)); // never asked for
    b.peer.handle(notInterested); // which makes us choke it
    release();
    await settle();
    expect(a.conn.blocks).toEqual([`block:0:${BLOCK}:${BLOCK}`, `block:0:${3 * BLOCK}:${BLOCK}`]);
    expect(b.conn.blocks).toEqual([]);
    expect(b.conn.sent.at(-1)).toBe('choke');
  });

  it('stays within the upload limit, over all peers together', async () => {
    const { connect } = setup({ limit: 320 * 1024 }); // a block every 50 ms
    const peers = [connect(), connect()];
    const started = Date.now();
    peers.forEach(({ peer }) => {
      peer.handle(interested);
      for (let n = 0; n < 5; n += 1) peer.handle(request(0, n * BLOCK, BLOCK));
    });
    while (peers.some(({ conn }) => conn.blocks.length < 5)) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(Date.now() - started).toBeGreaterThan(300); // 10 blocks take 450 ms, less the 100 ms burst
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('shares one limit between torrents', async () => {
    const limit = new RateLimiter(320 * 1024);
    const peers = [setup({ limit }).connect(), setup({ limit }).connect()];
    const started = Date.now();
    peers.forEach(({ peer }) => {
      peer.handle(interested);
      for (let n = 0; n < 5; n += 1) peer.handle(request(0, n * BLOCK, BLOCK));
    });
    while (peers.some(({ conn }) => conn.blocks.length < 5)) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(Date.now() - started).toBeGreaterThan(300);
  });

  it('logs a file it cannot read once, and goes on', async () => {
    const logs: string[] = [];
    const { connect } = setup({
      log: (m) => logs.push(m),
      read: async (index, _b, length) => (index === 0 ? Promise.reject(new Error('gone')) : Buffer.alloc(length)),
    });
    const { conn, peer } = connect();
    peer.handle(interested);
    [request(0, 0, 1), request(0, 1, 1), request(1, 0, 1)].forEach((r) => peer.handle(r));
    await settle();
    expect(logs).toEqual(['Could not read piece 0 to upload it: gone']);
    expect(conn.blocks).toEqual(['block:1:0:1']);
  });
});

describe('upload slots', () => {
  type Connected = { conn: FakeConnection; peer: UploadPeer };
  const unchoked = (peers: Connected[]) => peers.flatMap(({ conn }, i) => (conn.unchoked ? [i] : []));

  it('unchokes interested peers at once while slots are free, 4 plus 1 rotating', () => {
    const { connect } = setup();
    const peers = Array.from({ length: 8 }, connect);
    expect(unchoked(peers)).toEqual([]);
    peers.slice(1).forEach(({ peer }) => peer.handle(interested));
    expect(unchoked(peers)).toEqual([1, 2, 3, 4, 5]);
    // A peer that leaves, or loses interest, makes room for the next.
    peers[2]?.peer.close();
    peers[3]?.peer.handle(notInterested);
    expect(unchoked(peers).filter((i) => i !== 2)).toEqual([1, 4, 5, 6, 7]);
  });

  it('gives the slots to the best uploaders each round, and rotates the extra one', () => {
    jest.useFakeTimers();
    const { connect } = setup();
    const peers = Array.from({ length: 10 }, connect);
    peers.forEach(({ peer }) => peer.handle(interested));
    const extras = new Set<number>();
    for (let round = 0; round < 60; round += 1) {
      [6, 7, 8, 9].forEach((i) => peers[i]?.peer.addReceived(1000 * i));
      jest.advanceTimersByTime(RECHOKE);
      const now = unchoked(peers);
      expect(now).toHaveLength(5);
      expect(now.slice(1)).toEqual([6, 7, 8, 9]);
      extras.add(now[0] as number);
    }
    expect(extras.size).toBeGreaterThan(2); // 20 rotations among 6 peers
  });

  it('ranks peers by how fast they download from us while seeding', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const { connect } = setup({ isSeeding: () => true, slots: 1 });
    const peers = Array.from({ length: 3 }, connect);
    peers.forEach(({ peer }) => peer.handle(interested)); // 0 gets the slot, 1 the extra one
    expect(unchoked(peers)).toEqual([0, 1]);
    peers[1]?.peer.handle(request(0, 0, BLOCK));
    await settle();
    // Peer 1 now holds the regular slot for good, so every rotation is between 0 and 2.
    for (let round = 0; round < 12; round += 1) {
      jest.advanceTimersByTime(RECHOKE);
      expect(unchoked(peers)).toContain(1);
      peers[1]?.peer.handle(request(0, round * 10, 10));
      await settle();
    }
  });
});
