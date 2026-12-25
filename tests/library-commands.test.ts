/** add, list, show, pause, resume and remove (Story 39), with and without a daemon. */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { main } from '../src/cli';
import { TorrentSummary } from '../src/summary';
import { captureIO } from './helpers/io';
import { MockPeer } from './helpers/mock-peer';
import { makeMultiFileTorrent, makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
let dir: string;
let home: string;
let downloads: string;
let tracker: MockTracker;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-lib-cmd-'));
  home = path.join(dir, 'home');
  downloads = path.join(dir, 'downloads');
  await fs.mkdir(home);
  await fs.mkdir(downloads);
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ port: 0, udp: false, peerTimeout: 5 }));
  tracker = await startMockTracker([]);
  cleanups.push(() => tracker.close());
});

afterEach(async () => {
  await main(['daemon', 'stop', '--home', home], captureIO());
  for (const fn of cleanups.splice(0).reverse()) await fn();
  await fs.rm(dir, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

async function run(args: string[], { tty = false, columns = 120 } = {}): Promise<Run> {
  const io = { ...captureIO(tty), cwd: downloads };
  (io.stdout as { columns?: number }).columns = columns;
  const code = await main([...args, '--home', home], io);
  return { code, out: io.out(), err: io.err() };
}

async function writeTorrent(fixture: TorrentFixture, name: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, fixture.file);
  return file;
}

async function seed(fixture: TorrentFixture): Promise<void> {
  const peer = await MockPeer.start(fixture.torrent);
  cleanups.push(() => peer.close());
  tracker.peers.push(peer.address);
}

async function list(): Promise<TorrentSummary[]> {
  return JSON.parse((await run(['list', '--json'])).out) as TorrentSummary[];
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

it('adds a torrent, starting the daemon, and downloads it in the background', async () => {
  const payload = crypto.randomBytes(PIECE * 3 + 5);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, 'movie.mkv');
  await seed(fixture);
  const file = await writeTorrent(fixture, 'movie.torrent');

  const added = await run(['add', file], { tty: true });
  expect(added.err).toBe('');
  expect(added.code).toBe(0);
  expect(strip(added.out)).toBe(
    'Downloads now run in the background.\n' +
      `Added #1 movie.mkv, saving to ${path.join(downloads, 'movie.mkv').replace(os.homedir(), '~')}\n` +
      "See how it's going with: bittorrent-ts list\n",
  );
  await waitFor(async () => (await list())[0]?.state === 'done');
  expect(await fs.readFile(path.join(downloads, 'movie.mkv'))).toEqual(payload);

  const table = strip((await run(['list'], { tty: true })).out).split('\n');
  expect(table[0]).toMatch(/^# +Done +Status +Size +Shared +Name$/); // nothing is moving, so no speeds
  expect(table[1]).toMatch(/^1 +100% +Finished +49\.2 KB .* movie\.mkv$/);
  expect(table[3]).toBe('1 torrent · 1 finished');

  expect(strip((await run(['add', file])).out)).toBe('Already in your list: #1 movie.mkv\n');
  const shown = strip((await run(['show', '1'])).out);
  expect(shown).toMatch(/^movie\.mkv\n  Status +Finished/);
  expect(shown).toContain('Files (1)\n  49.2 KB  movie.mkv');
}, 40_000);

it('checks a finished torrent again with show --recheck, and says when its files are gone', async () => {
  const payload = crypto.randomBytes(PIECE * 3);
  const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, 'film.mkv');
  await seed(fixture);
  await run(['add', await writeTorrent(fixture, 'film.torrent')]);
  await waitFor(async () => (await list())[0]?.state === 'done');

  const rechecked = await run(['show', '--recheck', '1'], { tty: true });
  expect(rechecked.code).toBe(0);
  expect(strip(rechecked.out)).toBe(
    'Checking the files of #1 film.mkv in the background; anything missing is downloaded again\nFollow it with: bittorrent-ts show 1\n',
  );
  await waitFor(async () => (await list())[0]?.state === 'done');

  await run(['daemon', 'stop']);
  await fs.rm(path.join(downloads, 'film.mkv'));
  await run(['daemon', 'start']);
  await waitFor(async () => (await list())[0]?.missingFiles === true);
  const table = strip((await run(['list'], { tty: true })).out).split('\n');
  expect(table[1]).toMatch(/^1 +0\.0% +Files missing +49\.2 KB .* film\.mkv$/);
  expect(table[2]).toMatch(/^ +The downloaded files are gone\.$/);
  expect(await fs.readdir(downloads)).toEqual([]);

  const refused = await run(['show', '--recheck', '1']);
  expect(refused).toMatchObject({ code: 1, out: '' });
  expect(refused.err).toMatch(/missing; resume it to download them again/);

  expect(strip((await run(['resume', '1'])).out)).toBe('Resumed #1 film.mkv\n');
  await waitFor(async () => (await list())[0]?.state === 'done');
  expect(await fs.readFile(path.join(downloads, 'film.mkv'))).toEqual(payload);
}, 60_000);

it('works on the library while the daemon is stopped', async () => {
  const fixture = makeTorrentFile(crypto.randomBytes(PIECE * 2), PIECE, tracker.announceUrl, 'later.iso');
  const file = await writeTorrent(fixture, 'later.torrent');

  const added = await run(['add', '--paused', file, '-o', 'isos']);
  expect(added.out).toBe(`Added #1 later.iso (paused), saving to ${path.join(downloads, 'isos', 'later.iso').replace(os.homedir(), '~')}\n`);
  expect((await run(['daemon', 'status'])).code).toBe(3); // adding paused needs no daemon

  expect((await run(['resume', '1', '--no-start'])).code).toBe(3);
  expect((await run(['pause', '1'])).out).toBe('#1 later.iso was already paused\n');
  expect(await list()).toEqual([expect.objectContaining({ state: 'paused', desired: 'paused', size: PIECE * 2 })]);

  // Wanting it to run, without a daemon, means it's stopped; list says why.
  const piped = await run(['list']);
  expect(piped.out).toBe(`1\t${fixture.torrent.infoHash.toString('hex')}\tpaused\t0\t${PIECE * 2}\t0\t0\tlater.iso\n`);

  expect((await run(['remove', 'later'])).code).toBe(2); // not a number or a hash
  const removed = await run(['remove', fixture.torrent.infoHash.toString('hex').slice(0, 6)]);
  expect(removed).toEqual({ code: 0, out: 'Removed #1 later.iso\n', err: '' });
  expect(strip((await run(['list'], { tty: true })).out)).toBe('No torrents yet. Add one with: bittorrent-ts add <torrent-file|magnet-link>\n');
});

it('shows the last known state when the daemon is not running', async () => {
  const fixture = makeTorrentFile(crypto.randomBytes(PIECE), PIECE, tracker.announceUrl, 'stuck.bin');
  const file = await writeTorrent(fixture, 'stuck.torrent');
  await run(['add', file]); // nobody has it
  await run(['daemon', 'stop']);
  const out = strip((await run(['list'], { tty: true })).out);
  expect(out).toMatch(/^1 +0\.0% +(Stopped|Failed)/m);
  if (out.includes('Stopped')) {
    expect(out).toContain("Nothing is downloading: the background process is stopped. Start it with: bittorrent-ts daemon start");
  }
}, 30_000);

it('removes a multi-file torrent, deleting only its own files', async () => {
  const fixture = makeMultiFileTorrent(
    [
      { path: 'a/one.txt', content: crypto.randomBytes(100) },
      { path: 'two.bin', content: crypto.randomBytes(PIECE + 1) },
    ],
    PIECE,
    tracker.announceUrl,
    'album',
  );
  await seed(fixture);
  const file = await writeTorrent(fixture, 'album.torrent');
  await run(['add', file]);
  await waitFor(async () => (await list())[0]?.state === 'done');
  await fs.writeFile(path.join(downloads, 'album', 'a', 'notes.txt'), 'mine');
  await fs.writeFile(path.join(downloads, 'other.txt'), 'mine too');

  const refused = await run(['remove', '1', '--delete-files']);
  expect(refused.code).toBe(2);
  expect(refused.err).toMatch(/add -y to delete without asking/);

  const removed = await run(['rm', '1', '--delete-files', '-y']);
  expect(strip(removed.out)).toBe('Removed #1 album; deleted its files (16.5 KB)\n');
  expect((await fs.readdir(downloads)).sort()).toEqual(['album', 'other.txt']);
  expect(await fs.readdir(path.join(downloads, 'album'))).toEqual(['a']);
  expect(await fs.readdir(path.join(downloads, 'album', 'a'))).toEqual(['notes.txt']);
}, 40_000);

it('explains what is wrong with a command', async () => {
  expect((await run(['add'])).err).toMatch(/Say what to add/);
  const missing = await run(['add', 'nope.torrent']);
  expect(missing).toMatchObject({ code: 1, err: 'Error: The .torrent file can\'t be opened. Check its name and folder.\n  Details: Could not load torrent file "nope.torrent": file not found\n' });
  expect((await run(['daemon', 'status'])).code).toBe(3); // a bad source doesn't start the daemon
  expect((await run(['pause'])).err).toMatch(/Say which torrents/);
  expect((await run(['show', '3'])).err).toMatch(/No torrent "3" in the library/);
  expect((await run(['list', 'x'])).err).toMatch(/to see one torrent, use: bittorrent-ts show x/);
});

it('uses the current directory when io is the process itself', async () => {
  // `process.cwd` is a function, not a path.
  const io = Object.assign(captureIO(), { cwd: process.cwd });
  const code = await main(['list', '--json', '--home', home], io as never);
  expect({ code, out: io.out() }).toEqual({ code: 0, out: '[]\n' });
});

describe('bittorrent-ts with nothing else', () => {
  it('shows how to start when the library is empty', async () => {
    const empty = strip((await run([], { tty: true })).out);
    expect(empty).toMatch(/^bittorrent-ts: no torrents yet\.\n\n  Download in the background: +bittorrent-ts add <torrent-file\|magnet-link>\n/);
  });

  it('lists the torrents in a terminal', async () => {
    const fixture = makeTorrentFile(crypto.randomBytes(PIECE), PIECE, tracker.announceUrl, 'kept.bin');
    await run(['add', '--paused', await writeTorrent(fixture, 'kept.torrent')]);
    const { code, out } = await run([], { tty: true });
    expect(code).toBe(0);
    expect(strip(out)).toMatch(/^# +Done +Status +Size +Shared +Name\n1 +0\.0% +Paused .* kept\.bin\n\n1 torrent · 1 paused\nDetails: bittorrent-ts show <#>/);
  });

  it('still explains the usage outside a terminal, so scripts never wait', async () => {
    const { code, out, err } = await run([]);
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(err).toMatch(/Missing <torrent-file>/);
  });
});
