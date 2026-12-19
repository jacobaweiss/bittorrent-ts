/** Real clients uploading to each other over loopback (Story 27). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ClientEvent, ClientOptions, ClientResult, downloadFromTorrentFile } from '../src/client';
import { PART_MARKER, PART_SUFFIX } from '../src/piece-writer';
import { MockPeer } from './helpers/mock-peer';
import { makeMultiFileTorrent, makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 32768;
const payload = crypto.randomBytes(PIECE * 20 + 500);
let dir: string;
let tracker: MockTracker;
const running: Client[] = [];
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-'));
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close());
});

afterEach(async () => {
  running.splice(0).forEach((c) => c.stop());
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  await fs.rm(dir, { recursive: true, force: true });
});

interface Client {
  dir: string;
  events: ClientEvent[];
  done: Promise<ClientResult>;
  completed: Promise<void>;
  stop: () => void;
}

const portOf = (announce: string) => Number(/&port=(\d+)/.exec(announce)?.[1]);
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Runs a client in `dir/<name>`, optionally with some pieces already there, and lists it with the tracker. */
async function startClient(
  name: string,
  { file, torrent }: TorrentFixture,
  options: ClientOptions = {},
  pieces?: (i: number) => boolean,
): Promise<Client> {
  const cwd = path.join(dir, name);
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 't.torrent'), file);
  if (pieces) {
    const part = Buffer.alloc(torrent.length);
    torrent.pieceHashes.forEach((_, i) => pieces(i) && torrent.payload.copy(part, i * PIECE, i * PIECE, (i + 1) * PIECE));
    await fs.writeFile(path.join(cwd, 'up.bin' + PART_SUFFIX), part);
    await fs.writeFile(path.join(cwd, 'up.bin' + PART_SUFFIX + PART_MARKER), torrent.infoHash.toString('hex'));
  }
  const controller = new AbortController();
  const events: ClientEvent[] = [];
  let onComplete = (): void => undefined;
  const completed = new Promise<void>((resolve) => (onComplete = resolve));
  const before = tracker.requests.length;
  const done = downloadFromTorrentFile('t.torrent', {
    cwd,
    port: 0,
    listen: { host: '127.0.0.1' },
    signal: controller.signal,
    minAnnounceGapMs: 50,
    peerTimeoutMs: 4000,
    reconnect: { reconnectBaseMs: 50 },
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'complete') onComplete();
    },
    ...options,
  });
  done.catch(() => undefined);
  const client = { dir: cwd, events, done, completed, stop: () => controller.abort() };
  running.push(client);
  await until(() => tracker.requests.length > before);
  tracker.peers.push({ ip: '127.0.0.1', port: portOf(tracker.requests[before] as string) });
  return client;
}

const single = () => makeTorrentFile(payload, PIECE, tracker.announceUrl, 'up.bin');
const isSaved = async (client: Client) => (await fs.readFile(path.join(client.dir, 'up.bin'))).equals(payload);
const lastAnnounce = (event: string) => tracker.requests.filter((r) => r.includes(`event=${event}`)).at(-1);

it('completes two clients that each have half the pieces from each other', async () => {
  const fixture = single();
  const a = await startClient('a', fixture, { seed: true }, (i) => i % 2 === 0);
  const b = await startClient('b', fixture, { seed: true }, (i) => i % 2 === 1);
  await Promise.all([a.completed, b.completed]);
  expect(await isSaved(a)).toBe(true);
  expect(await isSaved(b)).toBe(true);
  a.stop();
  b.stop();
  const [ra, rb] = await Promise.all([a.done, b.done]);
  // Each uploaded at least what the other was missing; a little more if end-game asked twice.
  expect(ra.uploadedBytes).toBeGreaterThanOrEqual(rb.totalBytes - rb.resumedBytes);
  expect(rb.uploadedBytes).toBeGreaterThanOrEqual(ra.totalBytes - ra.resumedBytes);
  expect(Number(/&uploaded=(\d+)/.exec(lastAnnounce('stopped') as string)?.[1])).toBeGreaterThan(PIECE * 9);
});

it('seeds a multi-file torrent after downloading it, and reports that to the tracker', async () => {
  const files = [
    { path: 'x/one', content: crypto.randomBytes(PIECE * 3 + 7) },
    { path: 'two', content: crypto.randomBytes(PIECE * 2) },
  ];
  const fixture = makeMultiFileTorrent(files, PIECE, tracker.announceUrl, 'set');
  const origin = await MockPeer.start(fixture.torrent);
  tracker.peers.push(origin.address);
  const seeder = await startClient('seeder', fixture, { seed: true });
  await seeder.completed;
  await until(() => lastAnnounce('completed') !== undefined);
  // From here on, only the seeder has the files.
  await origin.close();
  tracker.peers.shift();

  const leecher = await startClient('leecher', fixture);
  const result = await leecher.done;
  for (const file of files) {
    expect((await fs.readFile(path.join(leecher.dir, 'set', file.path))).equals(file.content)).toBe(true);
  }
  expect(await fs.readdir(seeder.dir)).not.toContain('set' + PART_SUFFIX);
  seeder.stop();
  const { uploadedBytes } = await seeder.done;
  expect(uploadedBytes).toBeGreaterThanOrEqual(result.totalBytes);
  expect(lastAnnounce('stopped')).toContain(`&uploaded=${uploadedBytes}&downloaded=${result.totalBytes}&left=0&`);
  expect(tracker.requests.filter((r) => r.includes(`&port=${portOf(tracker.requests[0] as string)}&`) && r.includes('event=completed'))).toHaveLength(1);
});

it('seeds a partial download that turns out to be complete, within the upload limit', async () => {
  const fixture = single();
  const seeder = await startClient('seeder', fixture, { seed: true, uploadLimit: 1024 * 1024 }, () => true);
  await seeder.completed;
  const started = Date.now();
  const leecher = await startClient('leecher', fixture);
  await leecher.done;
  expect(await isSaved(leecher)).toBe(true);
  expect(Date.now() - started).toBeGreaterThan(450); // 640 KiB at 1 MiB/s, less the burst
  seeder.stop();
  await seeder.done;
  // It downloaded nothing, so it never reported a completed download.
  expect(tracker.requests.filter((r) => r.includes('event=completed'))).toHaveLength(1);
});

it('uploads nothing with a limit of 0', async () => {
  const fixture = single();
  const selfish = await startClient('selfish', fixture, { uploadLimit: 0 }, (i) => i !== 3);
  const other = await startClient('other', fixture, { peerTimeoutMs: 300 });
  await until(() => selfish.events.some((e) => e.type === 'progress' && e.progress.activePeers > 0));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(other.events.flatMap((e) => (e.type === 'progress' ? [e.progress.completedPieces] : [])).at(-1)).toBe(0);
  selfish.stop();
  await expect(selfish.done).rejects.toThrow(/aborted/);
});
