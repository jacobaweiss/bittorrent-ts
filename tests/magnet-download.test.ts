/** Whole downloads from magnet links and trackerless torrents (Story 24). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { decode, encode } from '../src/bencode';
import { main } from '../src/cli';
import { ClientOptions, downloadFromMagnetLink, downloadFromTorrentFile } from '../src/client';
import { captureIO } from './helpers/io';
import { startMockDhtNode } from './helpers/mock-dht';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { compactPeers, makeMultiFileTorrent, makeTorrentFile, MockTrackerOptions, startMockTracker } from './helpers/swarm';

const payload = crypto.randomBytes(16384 * 6 + 100);
const { torrent, info } = makeTorrentFile(payload, 16384, 'http://x/a', 'magnet.bin');
const privateTorrent = makeTorrentFile(payload, 16384, 'http://x/a', 'magnet.bin', { private: 1 });

let dir: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magnet-'));
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  await fs.rm(dir, { recursive: true, force: true });
});

async function peer(options: MockPeerOptions = {}, of = torrent): Promise<MockPeer> {
  const started = await MockPeer.start(of, options);
  cleanups.push(() => started.close());
  return started;
}

async function tracker(peers: MockPeer[], options: MockTrackerOptions = {}) {
  const started = await startMockTracker(peers.map((p) => p.address), options);
  cleanups.push(() => started.close());
  return started;
}

async function dhtNode(peers: MockPeer[]) {
  const node = await startMockDhtNode({ values: peers.length > 0 ? [compactPeers(peers.map((p) => p.address))] : [] });
  cleanups.push(node.close);
  return { node, dht: { bootstrap: [`127.0.0.1:${node.port}`] } };
}

const magnet = (params = '', infoHash = torrent.infoHash) => `magnet:?xt=urn:btih:${infoHash.toString('hex')}${params}`;
const tr = (t: { announceUrl: string }) => `&tr=${encodeURIComponent(t.announceUrl)}`;
const run = (link: string, options: ClientOptions = {}) =>
  downloadFromMagnetLink(link, { cwd: dir, trackerRetryDelaysMs: [], reconnect: { reconnectBaseMs: 20 }, peerTimeoutMs: 4000, ...options });
const saved = async () => (await fs.readFile(path.join(dir, 'magnet.bin'))).equals(payload);

it('downloads a magnet link, fetching bad metadata again from another peer', async () => {
  const corrupt = Buffer.from(info);
  corrupt[corrupt.length - 10] = (corrupt.at(-10) as number) ^ 0xff;
  const bad = await peer({ metadata: { info: corrupt } });
  const good = await peer({ metadata: { info } });
  const t = await tracker([bad, good]);
  const logs: string[] = [];
  const result = await run(magnet(tr(t)), { maxConnections: 1, onEvent: (e) => e.type === 'log' && logs.push(e.message) });

  expect(result).toMatchObject({ name: 'magnet.bin', totalBytes: payload.length });
  expect(await saved()).toBe(true);
  expect(logs.join()).toMatch(/its metadata does not match the info hash/);
  // A nonzero `left` before the size is known, so trackers don't take us for a seed.
  expect(t.requests[0]).toMatch(/&left=16384&.*event=started/);
  expect(t.requests.at(-1)).toMatch(new RegExp(`&downloaded=${payload.length}&left=0&.*event=completed`));
});

it('uses only a peer from the link itself, and only the DHT', async () => {
  const seed = await peer({ metadata: { info } });
  await run(magnet(`&x.pe=127.0.0.1:${seed.port}`));
  expect(await saved()).toBe(true);
  await fs.rm(path.join(dir, 'magnet.bin'));
  await run(magnet(), { dht: (await dhtNode([seed])).dht });
  expect(await saved()).toBe(true);
});

it('gets both metadata and pieces from a peer that connects to us', async () => {
  const t = await tracker([]);
  const seed = await peer();
  const done = run(magnet(tr(t)), { listen: { host: '127.0.0.1' }, port: 0 });
  while (t.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const port = Number(/&port=(\d+)/.exec(t.requests[0] as string)?.[1]);
  let finished = false;
  void done.finally(() => (finished = true));
  // Reconnect until done: connections made before the metadata is known are dropped once it is.
  while (!finished) {
    await seed.dial(port, torrent, { metadata: { info } });
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await done;
  expect(await saved()).toBe(true);
});

it('turns off the DHT and peer exchange once the metadata says the torrent is private', async () => {
  const of = privateTorrent.torrent;
  const listed = await peer({ metadata: { info: privateTorrent.info }, latencyMs: 50 }, of);
  // Found only through the DHT. It has no metadata, so it can't be where that comes from.
  const unlisted = await peer({}, of);
  const { node, dht } = await dhtNode([unlisted]);
  const t = await tracker([listed], { respond: () => undefined });
  let queriesAtMetadata = -1;
  let connectionsAtMetadata = -1;
  await run(magnet(tr(t), of.infoHash), {
    dht,
    listen: { host: '127.0.0.1' },
    port: 0,
    onEvent: (e) => {
      if (e.type === 'metadata') {
        expect(e.torrent.isPrivate).toBe(true);
        queriesAtMetadata = node.queries.length;
        connectionsAtMetadata = unlisted.stats.connections;
      }
    },
  });
  expect(await saved()).toBe(true);
  expect(node.queries).toHaveLength(queriesAtMetadata);
  expect(node.queries.map((q) => String(q['q']))).not.toContain('announce_peer');
  expect(unlisted.stats.connections).toBe(connectionsAtMetadata);
  expect(unlisted.stats.blocksServed).toBe(0);
  // The first connection asked for metadata; the one for the download offers no extension.
  const handshakes = listed.stats.extended.filter((m) => m[0] === 0).map((m) => m.toString('latin1'));
  expect(handshakes[0]).toContain('11:ut_metadata');
  expect(handshakes.at(-1)).toContain('1:mde');
});

it('refuses metadata with unsafe file paths', async () => {
  const evil = makeMultiFileTorrent([{ path: 'a/../../evil', content: Buffer.from('x') }], 16384, 'http://x/a', 'dir');
  const seed = await peer({ metadata: { info: evil.info } }, evil.torrent);
  await expect(run(magnet(`&x.pe=127.0.0.1:${seed.port}`, evil.torrent.infoHash))).rejects.toThrow(
    /Could not use the torrent's metadata: Unsafe file path/,
  );
  expect(await fs.readdir(dir)).toEqual([]);
});

it('explains what went wrong when there is nobody to ask', async () => {
  await expect(run(magnet())).rejects.toThrow(/No HTTP\(S\) or UDP tracker found/);
  await expect(run(magnet(tr(await tracker([]))))).rejects.toThrow('Tracker returned no peers');
});

it('downloads a .torrent without announce through its own DHT nodes', async () => {
  const seed = await peer();
  const { node } = await dhtNode([seed]);
  const { file } = makeTorrentFile(payload, 16384, 'http://x/a', 'magnet.bin');
  const root = decode(file);
  delete root['announce'];
  root['nodes'] = [['127.0.0.1', node.port]];
  await fs.writeFile(path.join(dir, 't.torrent'), encode(root));
  await downloadFromTorrentFile('t.torrent', { cwd: dir, dht: { bootstrap: [] } });
  expect(await saved()).toBe(true);
  await expect(downloadFromTorrentFile('t.torrent', { cwd: dir })).rejects.toThrow(/No HTTP\(S\) or UDP tracker found/);
});

it('runs from the command line, without printing escapes from the link', async () => {
  const seed = await peer({ metadata: { info } });
  const io = captureIO();
  const link = magnet(`${tr(await tracker([seed]))}&dn=Nice%1b%5B31mname`);
  const code = await main([link, '--no-dht', '--no-port-mapping', '-p', '0', '-o', path.join(dir, 'magnet.bin')], io);
  expect({ code, err: io.err() }).toEqual({ code: 0, err: '' });
  expect(io.out()).toContain('Fetching metadata for Nice[31mname from peers...\n');
  expect(io.out()).toContain('Torrent:   magnet.bin\n');
  expect(await saved()).toBe(true);

  const bad = captureIO();
  expect(await main(['magnet:?xt=nope'], bad)).toBe(1);
  expect(bad.err()).toMatch(/^Error: Invalid magnet link/);
});
