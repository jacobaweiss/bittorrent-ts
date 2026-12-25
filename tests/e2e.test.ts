/**
 * End-to-end tests: a real `.torrent` file, a mock HTTP tracker, and mock TCP
 * peers on 127.0.0.1, driven through the CLI both in-process and as a child
 * process. Fully offline.
 */
import { ChildProcess, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { CliIO, main } from '../src/cli';
import { PART_SUFFIX } from '../src/piece-writer';
import { PeerAddress, percentEncodeBuffer } from '../src/tracker';
import { captureIO } from './helpers/io';
import { startMockDhtNode } from './helpers/mock-dht';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { encode } from '../src/bencode';
import {
  compactPeers,
  makeMultiFileTorrent,
  makeTorrentFile,
  MockTracker,
  MockTrackerOptions,
  MultiFileEntry,
  startMockTracker,
} from './helpers/swarm';

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli.ts');
// Absolute path: the child runs in a temp directory where 'ts-node' isn't resolvable.
const TS_NODE_REGISTER = require.resolve('ts-node/register/transpile-only');
const TORRENT_NAME = 'e2e-payload.bin';
const LENGTH = 100_000; // 4 pieces: 3 x 32768 + a 1696-byte final piece
const PIECE_LENGTH = 32_768;

/** Deterministic pseudo-random bytes (SHA-256 counter stream). */
function deterministicPayload(length: number, seed: string): Buffer {
  const chunks: Buffer[] = [];
  for (let i = 0; chunks.length * 32 < length; i += 1) {
    chunks.push(crypto.createHash('sha256').update(`${seed}:${i}`).digest());
  }
  return Buffer.concat(chunks).subarray(0, length);
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI here. Like `runCli`, it must never change the settings of a real router. */
function runInProcess(args: string[], io: CliIO): Promise<number> {
  return main(['--no-port-mapping', ...args], io);
}

describe('end-to-end', () => {
  let dir: string;
  let cleanups: Array<() => Promise<void>> = [];
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-e2e-'));
  });

  afterEach(async () => {
    children.splice(0).forEach((child) => child.exitCode === null && child.kill('SIGKILL'));
    await Promise.all(cleanups.map((fn) => fn()));
    cleanups = [];
    await fs.rm(dir, { recursive: true, force: true });
  });

  /**
   * Writes a `.torrent` for a deterministic payload, starts a tracker that
   * returns one mock peer per entry in `peerOptions`, and returns the paths.
   */
  async function setupSwarm(
    peerOptions: MockPeerOptions[],
    trackerOptions: MockTrackerOptions = {},
  ): Promise<{ torrentPath: string; payload: Buffer; tracker: MockTracker; peers: MockPeer[]; infoHash: Buffer }> {
    const payload = deterministicPayload(LENGTH, 'e2e');
    const addresses: PeerAddress[] = [];
    const tracker = await startMockTracker(addresses, trackerOptions);
    cleanups.push(() => tracker.close());

    const { file, torrent } = makeTorrentFile(payload, PIECE_LENGTH, tracker.announceUrl, TORRENT_NAME);
    const torrentPath = path.join(dir, 'test.torrent');
    await fs.writeFile(torrentPath, file);

    const peers: MockPeer[] = [];
    for (const options of peerOptions) {
      const peer = await MockPeer.start(torrent, options);
      cleanups.push(() => peer.close());
      peers.push(peer);
      addresses.push(peer.address);
    }
    return { torrentPath, payload, tracker, peers, infoHash: torrent.infoHash };
  }

  const MULTI_NAME = 'e2e-dataset';
  const MULTI_PIECE_LENGTH = 16_384;
  /** 6 files, 75107 bytes, 5 pieces: nested dirs, files smaller than a piece and a block, one empty. */
  const multiFiles = (): MultiFileEntry[] => [
    { path: 'docs/readme.txt', content: deterministicPayload(100, 'readme') },
    { path: 'docs/empty.txt', content: Buffer.alloc(0) },
    { path: 'data/part1.bin', content: deterministicPayload(40_000, 'part1') },
    { path: 'data/nested/tiny.bin', content: deterministicPayload(7, 'tiny') },
    { path: 'data/nested/part2.bin', content: deterministicPayload(30_000, 'part2') },
    { path: 'z.bin', content: deterministicPayload(5_000, 'z') },
  ];

  /** Like `setupSwarm`, for the multi-file torrent from `multiFiles()`. */
  async function setupMultiFileSwarm(
    peerOptions: MockPeerOptions[],
  ): Promise<{ torrentPath: string; files: MultiFileEntry[]; peers: MockPeer[]; tracker: MockTracker }> {
    const files = multiFiles();
    const addresses: PeerAddress[] = [];
    const tracker = await startMockTracker(addresses);
    cleanups.push(() => tracker.close());
    const { file, torrent } = makeMultiFileTorrent(files, MULTI_PIECE_LENGTH, tracker.announceUrl, MULTI_NAME);
    const torrentPath = path.join(dir, 'multi.torrent');
    await fs.writeFile(torrentPath, file);
    const peers: MockPeer[] = [];
    for (const options of peerOptions) {
      const peer = await MockPeer.start(torrent, options);
      cleanups.push(() => peer.close());
      peers.push(peer);
      addresses.push(peer.address);
    }
    return { torrentPath, files, peers, tracker };
  }

  /** Runs the CLI as a separate Node process (TypeScript via ts-node). */
  function runCli(args: string[]): { child: ChildProcess; result: Promise<RunResult>; output: () => string } {
    const child = spawn(process.execPath, ['-r', TS_NODE_REGISTER, CLI_ENTRY, '--no-port-mapping', ...args], {
      cwd: dir,
      env: { ...process.env, TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    const result = new Promise<RunResult>((resolve) =>
      child.on('close', (code) => resolve({ code, stdout, stderr })),
    );
    return { child, result, output: () => stdout + stderr };
  }

  async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false,
    );

  it('downloads a torrent from a mixed mock swarm through the CLI', async () => {
    const { torrentPath, payload, tracker, peers, infoHash } = await setupSwarm([
      { pieces: [0, 1] }, // first half, via Bitfield
      { pieces: [2, 3], announceAfterMs: 20 }, // second half, via late Have messages
      { closeAfterBlocks: 1 }, // has everything but drops mid-transfer
    ]);
    const io = captureIO();

    const port = await freePort();
    const code = await runInProcess(['--no-dht', torrentPath, '-o', `${dir}/downloads/`, '-p', String(port)], io);

    expect({ code, stderr: io.err() }).toEqual({ code: 0, stderr: '' });
    const outputPath = path.join(dir, 'downloads', TORRENT_NAME);
    expect((await fs.readFile(outputPath)).equals(payload)).toBe(true);
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);

    expect(io.out()).toContain(`Torrent:   ${TORRENT_NAME}`);
    expect(io.out()).toContain('Size:      97.7 KiB (4 pieces of 32.0 KiB)');
    expect(io.out()).toContain('Tracker returned 3 peers');
    expect(io.out()).toMatch(new RegExp(`Done: saved .*${TORRENT_NAME} \\(97\\.7 KiB\\) in \\d+:\\d\\d, average`));

    // The first announce carried the real info_hash and the torrent's size; the last reported completion.
    expect(tracker.requests).toHaveLength(2);
    expect(tracker.requests[0]).toContain(`info_hash=${percentEncodeBuffer(infoHash)}`);
    expect(tracker.requests[0]).toContain(
      `&port=${port}&uploaded=0&downloaded=0&left=100000&compact=1&numwant=50&event=started`,
    );
    expect(tracker.requests[1]).toContain('&downloaded=100000&left=0&compact=1&numwant=50&event=completed');

    // Pieces came from both partial peers.
    expect(peers[0]?.stats.blocksServed).toBeGreaterThan(0);
    expect(peers[1]?.stats.blocksServed).toBeGreaterThan(0);
  });

  it('downloads a multi-file torrent into a directory tree', async () => {
    const { torrentPath, files, peers, tracker } = await setupMultiFileSwarm([
      { pieces: [0, 2, 4] },
      { pieces: [1, 3], announceAfterMs: 20 },
      { closeAfterBlocks: 1 },
    ]);
    const io = captureIO();

    const code = await runInProcess(['--no-dht', torrentPath, '-o', path.join(dir, 'downloads')], io);

    expect({ code, stderr: io.err() }).toEqual({ code: 0, stderr: '' });
    const root = path.join(dir, 'downloads', MULTI_NAME);
    for (const file of files) {
      const written = await fs.readFile(path.join(root, ...file.path.split('/')));
      expect({ path: file.path, equal: written.equals(file.content) }).toEqual({ path: file.path, equal: true });
    }
    const tree = (await fs.readdir(root, { recursive: true })).map((p) => p.split(path.sep).join('/')).sort();
    expect(tree).toEqual([
      'data',
      'data/nested',
      'data/nested/part2.bin',
      'data/nested/tiny.bin',
      'data/part1.bin',
      'docs',
      'docs/empty.txt',
      'docs/readme.txt',
      'z.bin',
    ]);
    expect(await fs.readdir(path.join(dir, 'downloads'))).toEqual([MULTI_NAME]); // no .part left

    expect(io.out()).toContain('Size:      73.3 KiB (5 pieces of 16.0 KiB)');
    expect(io.out()).toContain('Files:     6\n');
    expect(io.out()).toContain(`Saving to: ${root}${path.sep}\n`);
    expect(io.out()).toContain(`Done: saved ${root}${path.sep} (73.3 KiB)`);
    expect(tracker.requests[0]).toContain('&left=75107&');
    expect(peers[0]?.stats.blocksServed).toBeGreaterThan(0);
    expect(peers[1]?.stats.blocksServed).toBeGreaterThan(0);
  });

  it('removes the partial directory with --no-keep when a multi-file download is interrupted', async () => {
    const { torrentPath, peers } = await setupMultiFileSwarm([{ pieces: [0, 1, 2, 3] }, { stall: true }]);

    const { child, result, output } = runCli(['--no-dht', '--no-keep', torrentPath]);
    await waitFor(() => output().includes('Tracker returned 2 peers') && (peers[1]?.stats.requests ?? 0) > 0);
    child.kill('SIGINT');
    const { code, stderr } = await result;

    expect(code).toBe(130);
    expect(stderr).toContain('Download interrupted.\nThe partial download was removed.');
    expect((await fs.readdir(dir)).sort()).toEqual(['multi.torrent']);
  }, 20_000);

  it('rejects a multi-file torrent with an unsafe path before contacting the tracker', async () => {
    const tracker = await startMockTracker([]);
    cleanups.push(() => tracker.close());
    const torrentPath = path.join(dir, 'evil.torrent');
    await fs.writeFile(
      torrentPath,
      encode({
        announce: tracker.announceUrl,
        info: {
          name: 'innocent',
          'piece length': 16_384,
          pieces: Buffer.alloc(20),
          files: [
            { length: 5, path: ['ok.txt'] },
            { length: 5, path: ['..', '..', 'evil.sh'] },
          ],
        },
      }),
    );
    const io = captureIO();

    const code = await runInProcess(['--no-dht', torrentPath], io);

    expect(code).toBe(1);
    expect(io.err()).toMatch(/^Error: This torrent is damaged[^\n]*\n  Details: Could not load torrent file .*Unsafe file path "\.\.\/\.\.\/evil\.sh"/);
    expect(tracker.requests).toHaveLength(0);
    expect(await fs.readdir(dir)).toEqual(['evil.torrent']);
  });

  it('runs as a standalone process and exits 0', async () => {
    const { torrentPath, payload, tracker } = await setupSwarm([{}, { pieces: [1, 3] }]);
    const port = await freePort();

    const { result } = runCli(['--no-dht', torrentPath, '--port', String(port)]);
    const { code, stdout, stderr } = await result;

    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('Done: saved');
    expect((await fs.readFile(path.join(dir, TORRENT_NAME))).equals(payload)).toBe(true);
    expect(tracker.requests[0]).toContain(`&port=${port}&`);
  }, 20_000);

  it('stops cleanly on Ctrl+C (SIGINT), exits 130, and leaves no empty partial file', async () => {
    const { torrentPath, peers, tracker } = await setupSwarm([{ stall: true }]);

    const { child, result, output } = runCli(['--no-dht', torrentPath]);
    await waitFor(() => output().includes('Tracker returned 1 peer') && (peers[0]?.stats.requests ?? 0) > 0);
    const signalledAt = Date.now();
    child.kill('SIGINT');
    const { code, stderr } = await result;

    expect(code).toBe(130);
    expect(Date.now() - signalledAt).toBeLessThan(3000); // no hanging sockets or timers
    expect(stderr).toContain('Received SIGINT, stopping');
    expect(stderr).toMatch(/Download interrupted\.\n$/);
    expect(tracker.requests.at(-1)).toContain('&event=stopped');
    expect(await exists(path.join(dir, TORRENT_NAME))).toBe(false);
    expect(await exists(path.join(dir, TORRENT_NAME + PART_SUFFIX))).toBe(false);
  }, 20_000);

  it.each<[string, NodeJS.Signals]>([
    ['Ctrl+C', 'SIGINT'],
    ['being killed outright', 'SIGKILL'],
  ])('continues after %s, requesting only the missing pieces', async (_label, signal) => {
    // Five of seven blocks: at least one whole piece, and at least one missing.
    const { torrentPath, payload, tracker, peers } = await setupSwarm([{ stallAfterBlocks: 5 }]);
    const part = path.join(dir, TORRENT_NAME + PART_SUFFIX);
    const piece = (i: number) => [i * PIECE_LENGTH, Math.min(LENGTH, (i + 1) * PIECE_LENGTH)] as const;
    const savedPieces = async (): Promise<number[]> => {
      const data = await fs.readFile(part).catch(() => Buffer.alloc(0));
      return [0, 1, 2, 3].filter((i) => data.length >= piece(i)[1] && data.subarray(...piece(i)).equals(payload.subarray(...piece(i))));
    };
    const { child, result } = runCli(['--no-dht', torrentPath]);
    await waitFor(() => peers[0]?.stats.blocksServed === 5);
    while ((await savedPieces()).length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    child.kill(signal);
    const { stderr } = await result;
    if (signal === 'SIGINT') expect(stderr).toContain(`The partial download is kept in ${await fs.realpath(part)}`);
    const saved = await savedPieces();
    const savedBytes = saved.reduce((sum, i) => sum + piece(i)[1] - piece(i)[0], 0);
    expect(saved.length).toBeLessThan(4);
    await peers[0]?.close();

    const fresh = await MockPeer.start(makeTorrentFile(payload, PIECE_LENGTH, tracker.announceUrl, TORRENT_NAME).torrent);
    cleanups.push(() => fresh.close());
    const before = tracker.requests.length;
    tracker.peers.splice(0, Infinity, fresh.address);
    const io = captureIO();
    expect(await runInProcess(['--no-dht', '-p', '0', '-o', path.join(dir, TORRENT_NAME), torrentPath], io)).toBe(0);

    expect(io.out()).toContain(`Resuming: ${saved.length} of 4 pieces already downloaded`);
    expect([...new Set(fresh.stats.requested.map(([index]) => index))].sort()).toEqual([0, 1, 2, 3].filter((i) => !saved.includes(i)));
    expect(tracker.requests[before]).toContain(`&downloaded=0&left=${LENGTH - savedBytes}&`);
    expect(tracker.requests.at(-1)).toMatch(new RegExp(`&downloaded=${LENGTH - savedBytes}&left=0&.*event=completed`));
    expect((await fs.readFile(path.join(dir, TORRENT_NAME))).equals(payload)).toBe(true);
    expect((await fs.readdir(dir)).sort()).toEqual([TORRENT_NAME, 'test.torrent']);
  }, 20_000);

  it('seeds with --seed until Ctrl+C, then exits 0', async () => {
    const { torrentPath, payload, tracker, peers } = await setupSwarm([{}]);
    const port = await freePort();
    const { child, result, output } = runCli(['--no-dht', '--seed', '-p', String(port), torrentPath]);
    await waitFor(() => output().includes('Seeding to other peers'));
    await peers[0]?.close();
    tracker.peers.splice(0, Infinity, { ip: '127.0.0.1', port });

    const io = captureIO();
    expect(await runInProcess(['--no-dht', '-p', '0', '-o', path.join(dir, 'copy.bin'), torrentPath], io)).toBe(0);
    expect((await fs.readFile(path.join(dir, 'copy.bin'))).equals(payload)).toBe(true);

    child.kill('SIGINT');
    const { code, stdout } = await result;
    expect(code).toBe(0);
    expect(stdout).toContain('Done: saved');
    expect(stdout).toMatch(/Uploaded (97\.7|1\d\d\.\d) KiB in total\.\n$/);
    expect(tracker.requests.at(-1)).toMatch(/&uploaded=1\d{5}&downloaded=100000&left=0&.*event=stopped/);
  }, 20_000);

  it('exits promptly on Ctrl+C even when the tracker never answers the stopped announce', async () => {
    const { torrentPath, peers } = await setupSwarm([{ stall: true }], {
      respond: (url) => (url.includes('event=stopped') ? 'hang' : undefined),
    });
    const { child, result } = runCli(['--no-dht', torrentPath]);
    await waitFor(() => (peers[0]?.stats.requests ?? 0) > 0);
    const signalledAt = Date.now();
    child.kill('SIGINT');
    expect((await result).code).toBe(130);
    expect(Date.now() - signalledAt).toBeLessThan(3000);
  }, 20_000);

  it('downloads through the DHT as a standalone process when the tracker is down', async () => {
    const { torrentPath, payload, tracker } = await setupSwarm([], { respond: () => ({ status: 404 }) });
    const { torrent } = makeTorrentFile(payload, PIECE_LENGTH, tracker.announceUrl, TORRENT_NAME);
    const peer = await MockPeer.start(torrent);
    cleanups.push(() => peer.close());
    const storing = await startMockDhtNode({ values: [compactPeers([peer.address])] });
    const bootstrap = await startMockDhtNode({ nodes: [storing] });
    cleanups.push(storing.close, bootstrap.close);

    const { result } = runCli([torrentPath, '-v', '-p', '0', '--dht-bootstrap', `127.0.0.1:${bootstrap.port}`]);
    const { code, stdout, stderr } = await result;

    expect(stderr).toContain('DHT lookup found 1 peer');
    expect({ code, done: stdout.includes('Done: saved') }).toEqual({ code: 0, done: true });
    expect((await fs.readFile(path.join(dir, TORRENT_NAME))).equals(payload)).toBe(true);
  }, 20_000);

  it('sends no DHT traffic with --no-dht', async () => {
    const { torrentPath } = await setupSwarm([{}]);
    const node = await startMockDhtNode();
    cleanups.push(node.close);
    const code = await runInProcess(
      [torrentPath, '--no-dht', '--dht-bootstrap', `127.0.0.1:${node.port}`, '-p', '0', '-o', path.join(dir, 'x')],
      captureIO(),
    );
    expect(code).toBe(0);
    expect(node.queries).toEqual([]);
  });

  it('stops promptly on Ctrl+C during a DHT lookup', async () => {
    const { torrentPath } = await setupSwarm([], { respond: () => 'hang' });
    const silent = await startMockDhtNode({ silent: true });
    cleanups.push(silent.close);
    const { child, result } = runCli([torrentPath, '-p', '0', '--dht-bootstrap', `127.0.0.1:${silent.port}`]);
    await waitFor(() => silent.queries.length > 0);
    const signalledAt = Date.now();
    child.kill('SIGINT');
    expect((await result).code).toBe(130);
    expect(Date.now() - signalledAt).toBeLessThan(3000);
  }, 20_000);

  it('exits 143 on SIGTERM', async () => {
    const { torrentPath, peers } = await setupSwarm([{ stall: true }]);
    const { child, result } = runCli(['--no-dht', torrentPath]);
    await waitFor(() => (peers[0]?.stats.requests ?? 0) > 0);
    child.kill('SIGTERM');
    expect((await result).code).toBe(143);
  }, 20_000);

  it('prints --help and exits 0 as a standalone process', async () => {
    const { code, stdout } = await runCli(['--help']).result;
    expect(code).toBe(0);
    expect(stdout).toContain('Usage: bittorrent-ts <torrent-file>... [options]');
  }, 20_000);

  it('reports a tracker failure on stderr and exits 1 without creating files', async () => {
    const { torrentPath } = await setupSwarm([], { failureReason: 'torrent not registered' });
    const io = captureIO();

    const code = await runInProcess(['--no-dht', torrentPath], io);

    expect(code).toBe(1);
    expect(io.err()).toMatch(/^Error: Nobody is sharing this right now\.[^\n]*\n  Details: All trackers failed:[\s\S]*torrent not registered/);
    expect(await fs.readdir(dir)).toEqual(['test.torrent']);
  });

  it('labels only real problems as warnings with -v, and sums up failed peers', async () => {
    const run = async (verbosity: string) => {
      const { torrentPath } = await setupSwarm([{ corruptPieces: [0] }, { latencyMs: 20 }, { closeAfterBlocks: 0 }]);
      const io = captureIO();
      const out = path.join(dir, `${verbosity}.bin`);
      expect(await runInProcess(['--no-dht', verbosity, '-p', '0', torrentPath, '-o', out], io)).toBe(0);
      return io.err();
    };
    const brief = await run('-v');
    expect(brief).toMatch(/^info: Listening for peers on port \d+$/m);
    expect(brief).toMatch(/^info: Tracker http.* returned 3 peers/m);
    expect(brief).toMatch(/^warning: Piece 0 .*failed SHA-1 verification/m);
    expect(brief).toMatch(/^info: \d+ peer connections? failed in the last \d+ s/m);
    expect(brief).not.toContain('Peer failed');
    expect(brief.split('\n').filter((l) => l.startsWith('warning:')).every((l) => /SHA-1|Bad data/.test(l))).toBe(true);

    const full = await run('-vv');
    expect(full).toMatch(/^info: Peer failed: 127\.0\.0\.1:\d+/m);
    expect(full).not.toContain('failed in the last');
  }, 20_000);

  it('shows the live dashboard in a terminal, and line-by-line output with --plain', async () => {
    const { torrentPath, payload } = await setupSwarm([{ latencyMs: 5 }]);
    // A real terminal, whatever TERM the tests run under (editors often set "dumb").
    const tty = { ...captureIO(true), env: { ...process.env, TERM: 'xterm-256color' } };
    expect(await runInProcess(['--no-dht', '-p', '0', torrentPath, '-o', path.join(dir, 'a.bin')], tty)).toBe(0);
    expect((await fs.readFile(path.join(dir, 'a.bin'))).equals(payload)).toBe(true);
    const screen = tty.out();
    expect(screen).toContain('\x1b[?25l'); // drawn in place, with the cursor hidden
    expect(screen.endsWith('\n\x1b[?25h')).toBe(true);
    const final = screen.slice(screen.lastIndexOf('\x1b[J') + 3);
    expect(final).toMatch(/✓ e2e-payload\.bin\n +Finished/);
    expect(final).not.toContain('Port mapping off'); // only with -v
    expect(screen).toMatch(/Done:.* saved .*a\.bin \(100\.0 KB\)/);

    const plain = { ...captureIO(true), env: { ...process.env, TERM: 'xterm-256color' } };
    expect(await runInProcess(['--no-dht', '--plain', '-p', '0', torrentPath, '-o', path.join(dir, 'b.bin')], plain)).toBe(0);
    expect(plain.out()).not.toContain('\x1b[?25l');
    expect(plain.out()).toContain(`Torrent:   ${TORRENT_NAME}`);

    // A dumb terminal gets line-by-line output too.
    const dumb = { ...captureIO(true), env: { ...process.env, TERM: 'dumb' } };
    expect(await runInProcess(['--no-dht', '-p', '0', torrentPath, '-o', path.join(dir, 'c.bin')], dumb)).toBe(0);
    expect(dumb.out()).not.toContain('\x1b[?25l');
  }, 20_000);

  describe('with several torrents', () => {
    /** A second torrent with its own tracker and seed, saved as `name`. */
    async function another(name: string, trackerOptions: MockTrackerOptions = {}) {
      const payload = deterministicPayload(50_000, name);
      const addresses: PeerAddress[] = [];
      const tracker = await startMockTracker(addresses, trackerOptions);
      cleanups.push(() => tracker.close());
      const { file, torrent } = makeTorrentFile(payload, 16_384, tracker.announceUrl, name);
      const torrentPath = path.join(dir, `${name}.torrent`);
      await fs.writeFile(torrentPath, file);
      const seed = await MockPeer.start(torrent, { latencyMs: 5 });
      cleanups.push(() => seed.close());
      addresses.push(seed.address);
      return { torrentPath, payload, tracker, seed, torrent, addresses };
    }

    it('downloads them at once, into the --out directory, all on the one --port', async () => {
      const first = await setupSwarm([{ latencyMs: 5 }]);
      const second = await another('second.bin');
      second.addresses.splice(0); // its seed can only connect to us
      const port = await freePort();
      const io = captureIO();
      const running = runInProcess(['--no-dht', first.torrentPath, second.torrentPath, '-o', path.join(dir, 'all'), '-p', String(port)], io);
      await waitFor(() => second.tracker.requests.length > 0);
      void second.seed.dial(port, second.torrent);
      const code = await running;
      expect({ code, stderr: io.err() }).toEqual({ code: 0, stderr: '' });
      expect((await fs.readFile(path.join(dir, 'all', TORRENT_NAME))).equals(first.payload)).toBe(true);
      expect((await fs.readFile(path.join(dir, 'all', 'second.bin'))).equals(second.payload)).toBe(true);
      expect(io.out()).toContain(`[${TORRENT_NAME}] Torrent:   ${TORRENT_NAME}`);
      expect(io.out()).toMatch(/^\[second\.bin\] Done: saved /m);
      expect(first.tracker.requests[0]).toContain(`&port=${port}&`);
      expect(second.tracker.requests[0]).toContain(`&port=${port}&`);
      expect(second.seed.stats.connections).toBe(1);
    }, 20_000);

    it('goes on with the others when one fails, and then exits 1', async () => {
      const failing = await another('failing.bin', { failureReason: 'unregistered torrent' });
      const good = await another('good.bin');
      const io = captureIO();
      const code = await runInProcess(['--no-dht', '-p', '0', failing.torrentPath, good.torrentPath, '-o', dir], io);
      expect(code).toBe(1);
      expect(io.err()).toMatch(/^\[failing\.bin\] Error: Nobody is sharing this[^\n]*\n  Details: All trackers failed:[\s\S]*unregistered torrent/m);
      expect((await fs.readFile(path.join(dir, 'good.bin'))).equals(good.payload)).toBe(true);
    }, 20_000);

    it('refuses two torrents that would be saved to the same place', async () => {
      const { torrentPath, payload } = await setupSwarm([{ latencyMs: 5 }]);
      const io = captureIO();
      const code = await runInProcess(['--no-dht', '-p', '0', torrentPath, torrentPath, '-o', dir], io);
      expect(code).toBe(1);
      expect(io.err()).toMatch(/Another torrent on the command line is saved to .* too/);
      expect((await fs.readFile(path.join(dir, TORRENT_NAME))).equals(payload)).toBe(true);
    }, 20_000);
  });

  it('reports when every peer fails and exits 1', async () => {
    const { torrentPath } = await setupSwarm([{ closeAfterBlocks: 1 }]);
    const io = captureIO();
    const code = await runInProcess(['--no-dht', '--no-keep', torrentPath, '-o', path.join(dir, 'out.bin'), '--peer-timeout', '1'], io);
    expect(code).toBe(1);
    expect(io.err()).toMatch(/Error: Nobody is sharing this[^\n]*\n  Details: All peers disconnected with \d of 4 pieces remaining \(no peer connected for 1 s\)/);
    expect(await exists(path.join(dir, 'out.bin' + PART_SUFFIX))).toBe(false);
  });
});
