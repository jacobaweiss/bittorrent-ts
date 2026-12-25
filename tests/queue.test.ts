/** The download queue (Story 45): limits, order, forced starts, and limits changed while running. */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { main } from '../src/cli';
import { ControlClient } from '../src/control';
import { parseSettings, RunningDaemon, startDaemonHere } from '../src/daemon';
import { emptyLibrary, LibraryStore, moveEntry, newEntry, setDesired } from '../src/library';
import { queueNotes, renderList, renderShow, stateText } from '../src/list-view';
import { ordinal } from '../src/wording';
import { TorrentDetail, TorrentSummary } from '../src/summary';
import { PLAIN_THEME } from '../src/theme';
import { DaemonSettings } from '../src/torrent-manager';
import { captureIO } from './helpers/io';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
let home: string;
let downloads: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-queue-'));
  home = path.join(dir, 'home');
  downloads = path.join(dir, 'downloads');
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close(), () => fs.rm(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function torrent(name: string, length = PIECE * 4): Promise<{ fixture: TorrentFixture; payload: Buffer; file: string }> {
  const payload = crypto.randomBytes(length);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, name);
  const file = path.join(path.dirname(home), `${name}.torrent`);
  await fs.writeFile(file, fixture.file);
  return { fixture, payload, file };
}

async function seed(fixture: TorrentFixture, options: MockPeerOptions = {}): Promise<MockPeer> {
  const peer = await MockPeer.start(fixture.torrent, options);
  cleanups.push(() => peer.close());
  tracker.peers.push(peer.address);
  return peer;
}

async function daemon(limits: Partial<DaemonSettings>, manager = {}): Promise<RunningDaemon> {
  const d = await startDaemonHere({
    home,
    overrides: { port: 0, dht: false, mapPort: false, udp: false, ...limits },
    handleSignals: false,
    configPollMs: 50,
    manager: { clientOptions: { trackerRetryDelaysMs: [], peerTimeoutMs: 20_000 }, ...manager },
  });
  cleanups.push(() => d.shutdown());
  return d;
}

async function waitFor<T>(get: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const RUNNING = new Set(['starting', 'metadata', 'checking', 'downloading', 'seeding']);
/** Each torrent's name and what it's doing, with running states as one word. */
const states = (d: RunningDaemon): string[] => d.manager.list().map((t) => `${t.name}:${RUNNING.has(t.state) ? 'running' : t.state}`);
const byName = (d: RunningDaemon, name: string): TorrentSummary => d.manager.list().find((t) => t.name === name) as TorrentSummary;
const hash = (t: { fixture: TorrentFixture }): string => t.fixture.torrent.infoHash.toString('hex');

/** Adds torrents in this order, all of whose seeds hold their pieces back unless given options. */
async function addAll(d: RunningDaemon, names: string[], options: Record<string, MockPeerOptions> = {}): Promise<Record<string, { fixture: TorrentFixture; payload: Buffer; file: string }>> {
  const made: Record<string, { fixture: TorrentFixture; payload: Buffer; file: string }> = {};
  for (const name of names) {
    const t = await torrent(name);
    made[name] = t;
    await seed(t.fixture, options[name] ?? { stall: true });
    await d.manager.add({ source: t.file, outputDir: downloads });
  }
  return made;
}

describe('the queue', () => {
  it('downloads only as many as the limit, and starts the next when one completes', async () => {
    const d = await daemon({ maxActiveDownloads: 2 });
    // a is slow but finishes; the others never get anywhere.
    const made = await addAll(d, ['a', 'b', 'c', 'd'], { a: { blockEveryMs: 300 } });
    expect(states(d)).toEqual(['a:running', 'b:running', 'c:queued', 'd:queued']);
    expect(byName(d, 'c').queue).toEqual({ kind: 'download', position: 1, active: 2, limit: 2 });
    expect(byName(d, 'd').queue).toEqual({ kind: 'download', position: 2, active: 2, limit: 2 });

    await waitFor(() => byName(d, 'a').state === 'done');
    await waitFor(() => states(d).join() === 'a:done,b:running,c:running,d:queued');
    expect(byName(d, 'd').queue).toMatchObject({ position: 1, active: 2 });
    expect(await fs.readFile(path.join(downloads, 'a'))).toEqual(made['a']?.payload);
  });

  it('starts a torrent moved to the top ahead of the others, without stopping the one running', async () => {
    const d = await daemon({ maxActiveDownloads: 1 });
    await addAll(d, ['a', 'b', 'c'], { a: { blockEveryMs: 300 } });
    expect(states(d)).toEqual(['a:running', 'b:queued', 'c:queued']);

    const moved = await d.manager.move(d.manager.resolve('3'), 'top');
    expect(moved).toMatchObject({ name: 'c', number: 1, state: 'queued', queue: { position: 1 } });
    expect(states(d)).toEqual(['c:queued', 'a:running', 'b:queued']);
    const { library } = await new LibraryStore(home).load();
    expect(library.torrents.map((t) => t.name)).toEqual(['c', 'a', 'b']); // saved

    await waitFor(() => byName(d, 'a').state === 'done');
    await waitFor(() => states(d).join() === 'c:running,a:done,b:queued');
  });

  it('queues a resumed torrent when the slots are full, and forceStart ignores the limit until paused', async () => {
    const d = await daemon({ maxActiveDownloads: 1 });
    // a gets half its pieces, then nothing more.
    const made = await addAll(d, ['a', 'b'], { a: { pieces: [0, 1] } });
    await waitFor(() => byName(d, 'a').doneBytes === PIECE * 2);
    const a = hash(made['a'] as { fixture: TorrentFixture });

    await d.manager.pause(a);
    await waitFor(() => states(d).join() === 'a:paused,b:running');
    const resumed = await d.manager.resume(a);
    expect(resumed).toMatchObject({ state: 'queued', doneBytes: PIECE * 2, queue: { position: 1, active: 1, limit: 1 } });

    const forced = await d.manager.forceStart(a);
    expect(forced).toMatchObject({ forced: true });
    expect(states(d)).toEqual(['a:running', 'b:running']);
    await waitFor(() => byName(d, 'a').state === 'downloading' && byName(d, 'a').doneBytes === PIECE * 2); // kept its pieces

    await d.manager.pause(a);
    expect(byName(d, 'a').forced).toBeUndefined();
    expect((await d.manager.resume(a)).state).toBe('queued');
    const { library } = await new LibraryStore(home).load();
    expect(library.torrents[0]?.forced).toBeUndefined();
  });

  it('keeps a forced start after a restart', async () => {
    let d = await daemon({ maxActiveDownloads: 1 });
    const made = await addAll(d, ['a', 'b']);
    await d.manager.forceStart(hash(made['b'] as { fixture: TorrentFixture }));
    await d.shutdown();
    d = await daemon({ maxActiveDownloads: 1 });
    expect(states(d)).toEqual(['a:running', 'b:running']);
    expect(byName(d, 'b').forced).toBe(true);
  });

  it('applies a limit changed in config.json at once, stopping the last ones beyond a lower limit', async () => {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ maxActiveDownloads: 1 }));
    const d = await startDaemonHere({
      home,
      overrides: { port: 0, dht: false, mapPort: false, udp: false },
      handleSignals: false,
      configPollMs: 50,
      manager: { clientOptions: { trackerRetryDelaysMs: [], peerTimeoutMs: 20_000 } },
    });
    cleanups.push(() => d.shutdown());
    const lines: string[] = [];
    d.log.subscribe((line) => lines.push(line.message));
    await addAll(d, ['a', 'b', 'c'], { c: { pieces: [0] } });
    expect(states(d)).toEqual(['a:running', 'b:queued', 'c:queued']);

    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ maxActiveDownloads: 3, port: 7000 }));
    await waitFor(() => states(d).join() === 'a:running,b:running,c:running');
    expect(d.info().settings.maxActiveDownloads).toBe(3);
    await waitFor(() => byName(d, 'c').doneBytes === PIECE);

    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ maxActiveDownloads: 1, port: 7000 }));
    await waitFor(() => states(d).join() === 'a:running,b:queued,c:queued');
    expect(byName(d, 'c')).toMatchObject({ doneBytes: PIECE, queue: { position: 2, active: 1, limit: 1 } }); // kept what it had
    expect(lines).toContain('config.json changed: downloads at once 3, seeds at once 5');
    expect(lines.some((l) => l.startsWith('config.json changed port: restart the daemon'))).toBe(true);

    await fs.writeFile(path.join(home, 'config.json'), '{ not json');
    await waitFor(() => lines.some((l) => /not valid JSON.*keeping the settings as they were/.test(l)));
    expect(states(d)).toEqual(['a:running', 'b:queued', 'c:queued']);
  });

  it("doesn't count a download with no peers for a while, and doesn't stop the next one when it gets some", async () => {
    const d = await daemon({ maxActiveDownloads: 1 }, { stallMs: 400, queueCheckMs: 50 });
    const dead = await torrent('dead');
    await d.manager.add({ source: dead.file, outputDir: downloads }); // nobody has it
    await addAll(d, ['b']);
    expect(states(d)).toEqual(['dead:running', 'b:queued']);
    await waitFor(() => byName(d, 'b').state !== 'queued');
    expect(byName(d, 'dead')).toMatchObject({ state: 'downloading', stalled: true });

    // It finds a peer: it counts again, but b keeps its slot.
    await seed(dead.fixture, { stall: true });
    await d.manager.recheck(hash(dead)); // restarts it, so that it asks the tracker again
    await waitFor(() => byName(d, 'dead').peers === 1 && byName(d, 'dead').stalled === undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(states(d)).toEqual(['dead:running', 'b:running']);
  });

  it('seeds only as many finished torrents as maxActiveSeeds, queueing the rest to seed', async () => {
    const d = await daemon({ maxActiveSeeds: 1 });
    const a = await torrent('a');
    const b = await torrent('b');
    await seed(a.fixture);
    await d.manager.add({ source: a.file, outputDir: downloads, seed: true });
    await waitFor(() => byName(d, 'a').state === 'seeding');
    await seed(b.fixture);
    await d.manager.add({ source: b.file, outputDir: downloads, seed: true });
    await waitFor(() => byName(d, 'b').state === 'queued');
    expect(byName(d, 'b')).toMatchObject({ completedAt: expect.any(String), queue: { kind: 'seed', position: 1, active: 1, limit: 1 } });
    expect(await fs.readFile(path.join(downloads, 'b'))).toEqual(b.payload);

    await d.manager.pause(hash(a));
    await waitFor(() => byName(d, 'b').state === 'seeding');
    expect(byName(d, 'a').state).toBe('paused');
  });

  it('answers queue and forceStart on the control socket', async () => {
    const d = await daemon({ maxActiveDownloads: 1 });
    await addAll(d, ['a', 'b', 'c']);
    const client = await ControlClient.connect(home);
    cleanups.push(async () => client.close());
    expect(await client.call('queue', { id: '3', move: 'up' })).toMatchObject({ name: 'c', number: 2, state: 'queued', queue: { position: 1 } });
    expect(await client.call('queue', { id: '2', move: 'bottom' })).toMatchObject({ name: 'c', number: 3, queue: { position: 2 } });
    await expect(client.call('queue', { id: '1', move: 'sideways' })).rejects.toThrow('"move" must be one of: top, up, down, bottom');
    expect(await client.call('forceStart', { id: '3' })).toMatchObject({ name: 'c', forced: true });
    expect(states(d)).toEqual(['a:running', 'b:queued', 'c:running']);
  });
});

describe('queue commands without a daemon', () => {
  async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const io = { ...captureIO(false), cwd: downloads };
    const code = await main([...args, '--home', home], io);
    return { code, out: io.out(), err: io.err() };
  }

  it('moves torrents in the library, and says where to', async () => {
    await fs.mkdir(downloads, { recursive: true });
    for (const name of ['a', 'b', 'c']) {
      const t = await torrent(name);
      expect((await run(['add', '--paused', t.file])).code).toBe(0);
    }
    expect(await run(['queue', '3', 'top'])).toEqual({ code: 0, out: "Moved c to the top of the queue: it's now #1\n", err: '' });
    expect((await run(['queue', '1', 'up'])).out).toBe('#1 c is already at the top\n');
    expect((await run(['queue', '2', 'down'])).out).toBe("Moved a down the queue: it's now #3\n");
    const { library } = await new LibraryStore(home).load();
    expect(library.torrents.map((t) => t.name)).toEqual(['c', 'b', 'a']);

    const bad = await run(['queue', '1', 'sideways']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('Say where to move it: top, up, down, bottom');
    expect((await run(['queue'])).code).toBe(2);
  });
});

describe('queue pieces', () => {
  const entry = (name: string): ReturnType<typeof newEntry> =>
    newEntry({ infoHash: crypto.createHash('sha1').update(name).digest('hex'), name, source: { kind: 'torrent' }, outputDir: '/tmp' });

  it('moves an entry to either end, or one place', () => {
    const library = { ...emptyLibrary(), torrents: ['a', 'b', 'c', 'd'].map(entry) };
    const names = (move: Parameters<typeof moveEntry>[2], name: string): string =>
      moveEntry(library, library.torrents.find((t) => t.name === name)?.infoHash ?? '', move)
        .torrents.map((t) => t.name)
        .join('');
    expect(names('top', 'c')).toBe('cabd');
    expect(names('bottom', 'b')).toBe('acdb');
    expect(names('up', 'c')).toBe('acbd');
    expect(names('down', 'c')).toBe('abdc');
    expect(names('up', 'a')).toBe('abcd');
    expect(names('down', 'd')).toBe('abcd');
  });

  it('forgets a forced start when paused', () => {
    const forced = { ...entry('a'), forced: true as const };
    const library = { ...emptyLibrary(), torrents: [forced] };
    expect(setDesired(library, forced.infoHash, 'running').torrents[0]?.forced).toBe(true);
    expect(setDesired(library, forced.infoHash, 'paused').torrents[0]?.forced).toBeUndefined();
  });

  it('reads the limits from config.json', () => {
    expect(parseSettings({ maxActiveDownloads: 2, maxActiveSeeds: 0 })).toMatchObject({ maxActiveDownloads: 2, maxActiveSeeds: 0 });
    expect(() => parseSettings({ maxActiveDownloads: -1 })).toThrow('"maxActiveDownloads" must be a whole number of torrents (0: no limit)');
    expect(() => parseSettings({ maxActiveSeeds: 'many' })).toThrow('"maxActiveSeeds" must be');
  });

  it('says what a queued torrent waits for, in list and show', () => {
    const theme = PLAIN_THEME;
    const base: TorrentSummary = {
      number: 3,
      infoHash: 'ab'.repeat(20),
      name: 'film\u001b[31m.mkv',
      state: 'queued',
      desired: 'running',
      seed: false,
      source: 'torrent',
      size: 1000,
      doneBytes: 250,
      downloadSpeed: 0,
      uploadSpeed: 0,
      downloadedBytes: 250,
      uploadedBytes: 0,
      activeSeconds: 10,
      outputDir: '/home/me/Downloads',
      addedAt: '2026-12-21T10:00:00.000Z',
      queue: { kind: 'download', position: 2, active: 3, limit: 3 },
    };
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal).join(' ')).toBe('1st 2nd 3rd 4th 11th 12th 13th 21st 22nd 101st 111th');
    expect(stateText(base, theme)).toBe('Waiting its turn, 2nd in line');
    const configPath = '/home/me/.local/state/bittorrent-ts/config.json';
    expect(renderList([base], { theme, width: 80 })[1]).toContain('Waiting 2nd');
    expect(queueNotes([base, { ...base, number: 4, queue: { kind: 'seed', position: 1, active: 5, limit: 5 } }], { theme, configPath, homedir: '/home/me' })).toEqual([
      '1 waiting its turn to download (3 downloading, limit 3). To run more at once, set "maxActiveDownloads" in ~/.local/state/bittorrent-ts/config.json.',
      '1 waiting its turn to share (5 sharing, limit 5). To run more at once, set "maxActiveSeeds" in ~/.local/state/bittorrent-ts/config.json.',
    ]);
    const detail: TorrentDetail = { ...base, private: false };
    const shown = renderShow(detail, { theme, width: 200, configPath, homedir: '/home/me' });
    expect(shown).toEqual(
      expect.arrayContaining([
        '  Status      Waiting its turn, 2nd in line',
        '  Queue       Waiting its turn to download, 2nd in line: 3 downloading, limit 3',
        '              To run more at once, set "maxActiveDownloads" in ~/.local/state/bittorrent-ts/config.json.',
        '              To start it now anyway: bittorrent-ts resume --force 3',
      ]),
    );
    expect(renderShow({ ...detail, state: 'downloading', forced: true }, { theme, width: 200 })).toContain(
      '  Queue       Forced to start: runs whatever the limits, until paused',
    );
  });
});
