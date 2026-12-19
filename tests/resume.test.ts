/** Continuing partial downloads (Story 25). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ClientEvent, ClientOptions, downloadFromMagnetLink, downloadFromTorrentFile } from '../src/client';
import { PART_MARKER } from '../src/piece-writer';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeMultiFileTorrent, makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
let dir: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-'));
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close());
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  await fs.rm(dir, { recursive: true, force: true });
});

async function seed({ torrent }: TorrentFixture, options: MockPeerOptions = {}): Promise<MockPeer> {
  const peer = await MockPeer.start(torrent, options);
  cleanups.push(() => peer.close());
  tracker.peers.splice(0, Infinity, peer.address);
  return peer;
}

async function run(fixture: TorrentFixture, options: ClientOptions = {}) {
  await fs.writeFile(path.join(dir, 't.torrent'), fixture.file);
  return downloadFromTorrentFile('t.torrent', { cwd: dir, trackerRetryDelaysMs: [], peerTimeoutMs: 3000, ...options });
}

const requestedPieces = (peer: MockPeer) => [...new Set(peer.stats.requested.map(([i]) => i as number))].sort((a, b) => a - b);

/** Leaves a `.part` for `one.bin` holding `data`. */
async function leavePart(fixture: TorrentFixture, data: Buffer): Promise<void> {
  await fs.writeFile(path.join(dir, 'one.bin.part'), data);
  await fs.writeFile(path.join(dir, 'one.bin.part' + PART_MARKER), fixture.torrent.infoHash.toString('hex'));
}

describe('a single file', () => {
  const payload = crypto.randomBytes(PIECE * 5 + 100);
  const make = () => makeTorrentFile(payload, PIECE, tracker.announceUrl, 'one.bin');

  it('downloads corrupt, cut-off, and missing pieces again, and reports the right totals', async () => {
    const fixture = make();
    const data = Buffer.from(payload.subarray(0, PIECE * 4 - 1)); // piece 3 is one byte short
    data[PIECE + 5] = (data[PIECE + 5] as number) ^ 1; // piece 1 is corrupt
    await leavePart(fixture, data);
    const peer = await seed(fixture);
    const events: ClientEvent[] = [];
    const result = await run(fixture, { onEvent: (e) => events.push(e) });

    expect(requestedPieces(peer)).toEqual([1, 3, 4, 5]);
    expect(result.resumedBytes).toBe(PIECE * 2);
    const left = payload.length - PIECE * 2;
    expect(tracker.requests[0]).toContain(`&downloaded=0&left=${left}&`);
    expect(tracker.requests.at(-1)).toContain(`&downloaded=${left}&left=0&`);
    expect(events.filter((e) => e.type === 'checking').at(-1)).toEqual({
      type: 'checking',
      progress: { checkedPieces: 6, totalPieces: 6, validPieces: 2 },
    });
    expect((await fs.readFile(path.join(dir, 'one.bin'))).equals(payload)).toBe(true);
  });

  it('finishes without contacting anyone when every piece is already there', async () => {
    const fixture = make();
    await leavePart(fixture, Buffer.concat([payload, Buffer.from('junk past the end')]));
    await run(fixture);
    expect(tracker.requests).toEqual([]);
    expect((await fs.readFile(path.join(dir, 'one.bin'))).equals(payload)).toBe(true);
    expect((await fs.readdir(dir)).sort()).toEqual(['one.bin', 't.torrent']);
  });

  it('keeps what it has when the download fails, unless told not to', async () => {
    const fixture = make();
    await seed(fixture, { stallAfterBlocks: 2, closeAfterMs: 200 });
    const events: ClientEvent[] = [];
    const options = { peerTimeoutMs: 300, onEvent: (e: ClientEvent) => events.push(e) };
    await expect(run(fixture, options)).rejects.toThrow(/pieces remaining/);
    expect(events.at(-1)).toEqual({ type: 'kept', path: path.join(dir, 'one.bin.part') });
    expect(await fs.readdir(dir)).toContain('one.bin.part');
    await expect(run(fixture, { ...options, keepPartial: false })).rejects.toThrow(/pieces remaining/);
    expect(await fs.readdir(dir)).toEqual(['t.torrent']);
  });

  it('refuses a .part of another torrent, before contacting the tracker', async () => {
    await leavePart(makeTorrentFile(crypto.randomBytes(10), PIECE, 'http://x/a', 'one.bin'), Buffer.from('other'));
    await expect(run(make())).rejects.toThrow(/partial download of another torrent/);
    expect(tracker.requests).toEqual([]);
    expect(await fs.readFile(path.join(dir, 'one.bin.part'), 'utf8')).toBe('other');
  });

  it('keeps the partial download when interrupted during the check', async () => {
    const fixture = make();
    await leavePart(fixture, payload.subarray(0, PIECE * 3));
    const controller = new AbortController();
    const events: ClientEvent[] = [];
    const onEvent = (e: ClientEvent) => {
      events.push(e);
      if (e.type === 'checking') controller.abort();
    };
    await expect(run(fixture, { signal: controller.signal, onEvent })).rejects.toThrow('Download aborted');
    expect(events.at(-1)?.type).toBe('kept');
    expect((await fs.stat(path.join(dir, 'one.bin.part'))).size).toBe(PIECE * 3);
  });

  it('resumes from a magnet link once the metadata is known', async () => {
    const fixture = make();
    await leavePart(fixture, payload.subarray(0, PIECE * 3));
    const peer = await seed(fixture, { metadata: { info: fixture.info } });
    const link = `magnet:?xt=urn:btih:${fixture.torrent.infoHash.toString('hex')}&x.pe=127.0.0.1:${peer.port}`;
    await downloadFromMagnetLink(link, { cwd: dir, peerTimeoutMs: 3000 });
    expect(requestedPieces(peer)).toEqual([3, 4, 5]);
    expect((await fs.readFile(path.join(dir, 'one.bin'))).equals(payload)).toBe(true);
  });
});

it('continues a multi-file download whose files are partly missing', async () => {
  const files = [
    { path: 'a/one', content: crypto.randomBytes(PIECE + 10) },
    { path: 'a/two', content: crypto.randomBytes(PIECE * 2) },
    { path: 'three', content: crypto.randomBytes(PIECE) },
  ];
  const fixture = makeMultiFileTorrent(files, PIECE, tracker.announceUrl, 'set');
  const partDir = path.join(dir, 'set.part');
  await fs.mkdir(path.join(partDir, 'a'), { recursive: true });
  await fs.writeFile(path.join(partDir, PART_MARKER), fixture.torrent.infoHash.toString('hex'));
  await fs.writeFile(path.join(partDir, 'a/one'), files[0]?.content as Buffer);
  await fs.writeFile(path.join(partDir, 'a/two'), (files[1]?.content as Buffer).subarray(0, PIECE));
  const peer = await seed(fixture);
  await run(fixture);
  expect(requestedPieces(peer)).toEqual([2, 3, 4]);
  for (const file of files) {
    expect((await fs.readFile(path.join(dir, 'set', file.path))).equals(file.content)).toBe(true);
  }
  expect((await fs.readdir(path.join(dir, 'set'))).sort()).toEqual(['a', 'three']);
});
