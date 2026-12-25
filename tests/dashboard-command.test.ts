/** `bittorrent-ts dashboard` against a real daemon (Story 41), in a stand-in terminal and in a real one. */
import { execFile, execFileSync } from 'child_process';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { main } from '../src/cli';
import { daemonInfo } from '../src/library-commands';
import { whatContinues } from '../src/tui/dashboard-command';
import { captureIO } from './helpers/io';
import { MockPeer, MockPeerOptions } from './helpers/mock-peer';
import { makeTorrentFile, MockTracker, startMockTracker, TorrentFixture } from './helpers/swarm';

const PIECE = 16384;
const REPO_ROOT = path.resolve(__dirname, '..');
let dir: string;
let home: string;
let tracker: MockTracker;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-dash-'));
  home = path.join(dir, 'home');
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ port: 0, udp: false, peerTimeout: 5 }));
  tracker = await startMockTracker([]);
});

/** Dashboards still open when a test fails, closed so that the next test isn't stuck behind them. */
const open: Array<{ type(keys: string): void; exit: Promise<number> }> = [];

afterEach(async () => {
  for (const term of open.splice(0)) {
    term.type('\x03\x03'); // closes a dialog, then the dashboard
    await term.exit;
  }
  await main(['daemon', 'stop', '--home', home], captureIO());
  await tracker.close();
  await fs.rm(dir, { recursive: true, force: true });
});

/** Adds paused torrents called `names`, without starting the daemon. */
async function addPaused(...names: string[]): Promise<void> {
  const files: string[] = [];
  for (const name of names) {
    const file = path.join(dir, `${name}.torrent`);
    await fs.writeFile(file, makeTorrentFile(crypto.randomBytes(PIECE), PIECE, tracker.announceUrl, name).file);
    files.push(file);
  }
  const io = captureIO();
  expect(await main(['add', '--paused', '-o', dir, ...files, '--home', home], io)).toBe(0);
}

/**
 * A terminal for `main()`: keys go in with `type`, and `screen()` is what
 * it shows, worked out from the cursor movements the dashboard writes.
 */
function fakeTerminal(columns = 100, rows = 30) {
  let written = '';
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: jest.fn(),
    setEncoding: jest.fn(),
    resume: jest.fn(),
    pause: jest.fn(),
  });
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns, rows, write: (t: string) => ((written += t), true) });
  const io = { stdin, stdout, stderr: { write: (t: string) => ((written += t), true) }, env: { ...process.env, TERM: 'xterm-256color' } };
  const screen = (): string[] => {
    const grid = Array.from({ length: rows }, () => '');
    let row = 0;
    const start = Math.max(0, written.lastIndexOf('\x1b[?1049h'));
    for (const [, args, command, text] of written.slice(start).matchAll(/\x1b\[([0-9;?]*)([A-Za-z])|([^\x1b]+)/g)) {
      // The dashboard always writes a whole line from its first column, then clears what's left of it.
      // Elsewhere, it only puts the cursor in a text field.
      if (command === 'H') {
        const [r, c = '1'] = (args as string).split(';');
        row = Number(r) - 1;
        if (c === '1') grid[row] = '';
      } else if (command === 'J') grid.fill('');
      else if (text !== undefined) grid[row] += text;
    }
    return grid;
  };
  return { io, stdin, type: (keys: string) => stdin.emit('data', keys), screen, written: () => written };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000, what?: () => unknown): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out${what ? `: ${JSON.stringify(what(), null, 1)}` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until a line on `term`, or the whole screen, matches `pattern`. */
const until = (term: ReturnType<typeof fakeTerminal>, pattern: RegExp) => waitFor(() => (term.screen().some((line) => pattern.test(line)) || pattern.test(term.screen().join('\n'))), 10_000, term.screen);

/** Runs `args` in `term`, closing it after the test if the test doesn't. */
function openIn(term: ReturnType<typeof fakeTerminal>, args: string[]): Promise<number> {
  const exit = main([...args, '--home', home], term.io as never);
  open.push({ type: term.type, exit });
  return exit;
}

it('opens, selects, filters and quits, leaving the terminal as it was and the daemon running', async () => {
  await addPaused('first.bin', 'second.bin', 'c.bin', 'd.bin', 'e.bin'); // enough for filters
  expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  const term = fakeTerminal();
  const exit = openIn(term, ['dash', '--no-color']);

  await until(term, /❯ . first\.bin[^\n]*\n {5}Paused/);
  expect(term.stdin.setRawMode).toHaveBeenCalledWith(true);
  expect(term.screen()[0]).toMatch(/^ Downloads {3}5 paused +↓ 0 B\/s $/);
  term.type('?');
  await until(term, /bittorrent-ts 1\.0\.0 · up 0:0\d · Port [1-9]\d* · DHT off$/); // the port peers reach, not the setting (0)
  term.type('?');
  term.type('j');
  expect(term.screen().join('\n')).toMatch(/‖ first\.bin[\s\S]*❯ ‖ second\.bin/);
  term.type('2'); // Active: nothing
  expect(term.screen()[1]).toMatch(/\[Active 0\]/);
  expect(term.screen().join('\n')).toContain('No torrents are active.');
  term.type('1'); // everything, and the selection is back
  expect(term.screen().join('\n')).toMatch(/‖ first\.bin[\s\S]*❯ ‖ second\.bin/);
  term.type('sq'); // by name

  expect(await exit).toBe(0);
  const out = term.written();
  expect(out.slice(out.lastIndexOf('\x1b[?1049l'))).toBe('\x1b[?1049lRun bittorrent-ts to come back.\nTo stop everything that runs in the background: bittorrent-ts daemon stop\n');
  expect(out.lastIndexOf('\x1b[?25h')).toBeGreaterThan(out.lastIndexOf('\x1b[?25l'));
  expect(term.stdin.setRawMode).toHaveBeenLastCalledWith(false);
  expect(term.stdin.listenerCount('data')).toBe(0);
  expect(await daemonInfo(home)).toBeDefined();
  const ui = JSON.parse(await fs.readFile(path.join(home, 'ui.json'), 'utf8'));
  expect(ui).toEqual({ filter: 'All', sort: 'name', reverse: false, selected: expect.stringMatching(/^[0-9a-f]{40}$/), showTab: 'Summary', toldHowToStop: true });

  // The next time, it opens where it was left.
  const again = fakeTerminal();
  const exit2 = openIn(again, ['dashboard', '--no-color']);
  await until(again, /❯ . second\.bin/);
  expect(again.screen()[1]).toMatch(/\[All 5\]/);
  again.type('\x03'); // Ctrl+C leaves too, and doesn't stop the daemon
  expect(await exit2).toBe(0);
  expect(await daemonInfo(home)).toBeDefined();
}, 30_000);

it('opens a torrent, switches tabs, moves to the next one and goes back (Story 42)', async () => {
  await addPaused('first.bin', 'second.bin');
  expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  const term = fakeTerminal();
  const exit = openIn(term, ['dashboard', '--no-color']);
  await until(term, /❯ . first\.bin/);
  term.type('\r');
  await until(term, /^ ‖ first\.bin +Paused $/);
  await until(term, /^ \[Summary\] {2}Files 1 {3}Technical details/); // the detail arrived
  term.type('\x1b[C\x1b[C'); // → →
  await until(term, /^ Info hash {3}[0-9a-f]{40}$/);
  expect(term.screen()[4]).toBe('   [General]  Peers   Trackers 1   Pieces ');
  term.type('\x1b[D');
  await until(term, /^ ❯ first\.bin +16\.4 KB$/);
  expect(term.screen().join('\n')).toContain('How much of each file is done shows while the torrent runs.');
  term.type('6');
  await until(term, /The piece map is available while the torrent runs\./);
  term.type('c'); // recheck: Story 44's, if this daemon has it
  await until(term, /^ (Recheck isn't available in this version\.|Checking the files of #1 first\.bin again\.)$/);
  term.type(']');
  await until(term, /^ ‖ second\.bin +Paused $/);
  expect(term.screen()[4]).toMatch(/\[Pieces\]/); // the tab stays
  term.type('\x1b');
  await until(term, /❯ . second\.bin/);
  expect(term.screen()[0]).toMatch(/2 paused/);
  expect(term.screen().join('\n')).not.toMatch(/\[All/); // too few for filters

  // Removed while it's open: back to the list, saying so.
  term.type('\r');
  await until(term, /^ ‖ second\.bin +Paused $/);
  expect(await main(['remove', '2', '--home', home], captureIO())).toBe(0);
  await until(term, /^ #2 second\.bin was removed\.$/);
  expect(term.screen()[1]).not.toMatch(/2 paused/);
  term.type('q');
  expect(await exit).toBe(0);
  const ui = JSON.parse(await fs.readFile(path.join(home, 'ui.json'), 'utf8'));
  expect(ui.showTab).toBe('Pieces');
}, 30_000);

it('opens within 500 ms with 50 torrents', async () => {
  await addPaused(...Array.from({ length: 50 }, (_, i) => `t${i}.bin`));
  expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  const term = fakeTerminal(120, 40);
  const started = Date.now();
  const exit = openIn(term, ['dashboard', '--no-color']);
  await until(term, /\[All 50\]/);
  expect(Date.now() - started).toBeLessThan(500);
  expect(term.screen().filter((line) => /t\d+\.bin/.test(line))).toHaveLength(34); // one line each, as many as fit above the line to add one
  term.type('q');
  expect(await exit).toBe(0);
}, 30_000);

it('shows when the daemon goes away, and comes back with it without a key press', async () => {
  await addPaused('kept.bin');
  expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  const term = fakeTerminal();
  const exit = openIn(term, ['dashboard', '--no-color']);
  await until(term, /kept\.bin/);
  expect(await main(['daemon', 'stop', '--home', home], captureIO())).toBe(0);
  await until(term, /^ Disconnected — reconnecting…$/);
  expect(term.screen().join('\n')).toContain('kept.bin'); // the last frame stays
  expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  await waitFor(() => !term.screen().some((line) => line.includes('Disconnected')) && /1 paused/.test(term.screen()[0] ?? ''), 10_000, term.screen);
  expect(term.screen().join('\n')).toContain('kept.bin');
  term.type('q');
  expect(await exit).toBe(0);
}, 30_000);

it('needs a terminal, and starts nothing with --no-start', async () => {
  // In a pipe: no.
  const pipe = captureIO();
  expect(await main(['dashboard', '--home', home], pipe)).toBe(2);
  expect(pipe.err()).toBe('Error: The dashboard needs a terminal. To list your torrents, use: bittorrent-ts list\n');
  const dumb = fakeTerminal();
  dumb.io.env.TERM = 'dumb';
  expect(await main(['dashboard', '--home', home], dumb.io as never)).toBe(2);

  const refused = fakeTerminal();
  expect(await main(['dashboard', '--no-start', '--home', home], refused.io as never)).toBe(3);
  expect(refused.written()).toContain("The daemon isn't running");

  expect(await daemonInfo(home)).toBeUndefined();
}, 30_000);

describe('bittorrent-ts with nothing else, in a terminal (Story 51)', () => {
  it('takes a new user from nothing to a download: paste a link, Enter', async () => {
    const payload = crypto.randomBytes(PIECE * 2);
    const fixture = makeTorrentFile(payload, PIECE, tracker.announceUrl, 'first.bin');
    const peer = await MockPeer.start(fixture.torrent, { metadata: { info: fixture.info } });
    try {
      await fs.mkdir(path.join(dir, 'Downloads'));
      const term = fakeTerminal();
      term.io.env.HOME = dir;
      const exit = openIn(term, ['--no-color']);
      await until(term, /Paste a magnet link, or drop a \.torrent file on this window\./);
      expect(term.written()).not.toMatch(/\[Y\/n\]|daemon/i);
      term.type('\x1b[200~nonsense\x1b[201~');
      await until(term, /That isn't a magnet link or a \.torrent file\./);
      term.type(`\x1b[200~magnet:?xt=urn:btih:${fixture.torrent.infoHash.toString('hex')}&dn=first.bin&x.pe=127.0.0.1:${peer.address.port}\x1b[201~`);
      await until(term, /Save in/);
      await until(term, /Downloads +│|Downloads +\|/);
      term.type('\r');
      await until(term, /first\.bin[^\n]*\n {5}Finished/);
      expect(await fs.readFile(path.join(dir, 'Downloads', 'first.bin'))).toEqual(payload);
      term.type('q');
      expect(await exit).toBe(0);
      const said = term.written().slice(term.written().lastIndexOf('\x1b[?1049l') + 8);
      expect(said).toBe('Run bittorrent-ts to come back.\nTo stop everything that runs in the background: bittorrent-ts daemon stop\n');

      // The second time, how to stop isn't said again.
      const again = fakeTerminal();
      const exit2 = openIn(again, ['--no-color']);
      await until(again, /❯ . first\.bin/);
      again.type('q');
      expect(await exit2).toBe(0);
      expect(again.written()).not.toContain('daemon stop');
    } finally {
      await peer.close();
    }
  }, 30_000);

  it('says why when the background process cannot start', async () => {
    await fs.writeFile(path.join(home, 'config.json'), '{"port": "x"}');
    const term = fakeTerminal();
    expect(await main(['--no-color', '--home', home], term.io as never)).toBe(1);
    expect(term.written()).toMatch(/"port" must be a whole number/);
    expect(term.written()).not.toContain('\x1b[?1049h');
  }, 30_000);
});

it('says what continues after leaving', () => {
  const t = (state: string, queue?: object) => ({ state, ...(queue && { queue }) }) as never;
  expect(whatContinues([t('downloading'), t('paused')])).toBe('1 download continues in the background. Run bittorrent-ts to see it.');
  expect(whatContinues([t('metadata'), t('queued', { kind: 'download' }), t('seeding')])).toBe('2 downloads continue in the background. Run bittorrent-ts to see them.');
  expect(whatContinues([t('seeding'), t('queued', { kind: 'seed' }), t('done')])).toBe('Still sharing 2 finished downloads in the background. Run bittorrent-ts to see them.');
  expect(whatContinues([t('done'), t('failed')])).toBe('Run bittorrent-ts to come back.');
});

const python = (() => {
  try {
    execFileSync('python3', ['-c', 'import pty, termios'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// Only a real terminal shows whether raw mode was really turned off again.
(python ? describe : describe.skip)('in a real pseudo-terminal', () => {
  async function inPty(steps: Array<[number, string]>, ...args: string[]) {
    const cli = [process.execPath, '-r', require.resolve('ts-node/register/transpile-only'), path.join(REPO_ROOT, 'src', 'cli.ts')];
    const { stdout } = await promisify(execFile)('python3', ['-I', path.join(__dirname, 'helpers', 'run-in-pty.py'), JSON.stringify(steps), ...cli, ...args, '--home', home], {
      env: { ...process.env, TERM: 'xterm-256color', TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json') },
    });
    return JSON.parse(stdout) as { code: number; restored: boolean; output: string };
  }

  beforeEach(async () => {
    await addPaused('real.bin');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
  });

  it('opens the show view, switches tabs, steps to the next torrent and goes back', async () => {
    await addPaused('other.bin');
    const run = await inPty([[4, '\r'], [1, '\t'], [1, ']'], [1, '\x1b'], [1, 'q']], 'dashboard');
    expect(run).toMatchObject({ code: 0, restored: true });
    const out = run.output;
    // In order: real.bin's summary, its files, other.bin's files (the tab stays), and the list again.
    const overview = out.indexOf('[Summary]');
    const files = out.indexOf('[Files 1]', overview);
    const next = out.indexOf('other.bin', files);
    const nextFiles = out.indexOf('[Files 1]', next);
    const list = out.indexOf('2 paused', nextFiles);
    expect([overview, files, next, nextFiles, list].every((i) => i > 0)).toBe(true);
    expect(out).toMatch(/\x1b\[\?1049l[^]*Run bittorrent-ts to come back/);
  }, 40_000);

  it('gives the terminal back after q, and after SIGTERM', async () => {
    const quit = await inPty([[4, 'j'], [0.5, 'q']], 'dashboard');
    expect(quit.output).toContain('real.bin');
    expect(quit).toMatchObject({ code: 0, restored: true });
    expect(quit.output).toMatch(/\x1b\[\?1049l[^]*Run bittorrent-ts to come back/);

    const killed = await inPty([[4, '!SIGTERM']], 'dashboard');
    expect(killed).toMatchObject({ code: 143, restored: true });
    expect(killed.output.lastIndexOf('\x1b[?1049l')).toBeGreaterThan(killed.output.lastIndexOf('\x1b[?1049h'));
    expect(await daemonInfo(home)).toBeDefined();
  }, 40_000);
});

describe('acting on torrents (Story 43)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((close) => close()));
  });

  /** A torrent of `pieces` pieces called `name`, and a peer that has it. */
  async function seeded(name: string, pieces: number, options: MockPeerOptions = {}): Promise<{ fixture: TorrentFixture; payload: Buffer; peer: MockPeer; file: string }> {
    const payload = crypto.randomBytes(PIECE * pieces);
    const addresses: Array<{ ip: string; port: number }> = [];
    const own = await startMockTracker(addresses); // with the peer, once it listens
    const fixture = makeTorrentFile(payload, PIECE, own.announceUrl, name);
    const peer = await MockPeer.start(fixture.torrent, { metadata: { info: fixture.info }, ...options });
    addresses.push(peer.address);
    cleanups.push(() => peer.close(), () => own.close());
    const file = path.join(dir, `${name}.torrent`);
    await fs.writeFile(file, fixture.file);
    return { fixture, payload, peer, file };
  }

  const magnetOf = (s: { fixture: TorrentFixture; peer: MockPeer }, name: string) =>
    `magnet:?xt=urn:btih:${s.fixture.torrent.infoHash.toString('hex')}&dn=${name}&x.pe=127.0.0.1:${s.peer.port}`;
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
  const fits = (term: ReturnType<typeof fakeTerminal>, columns: number) => term.screen().every((line) => line.length <= columns);

  it('adds magnet links from the dashboard: at once in metadata state, then downloading to the end', async () => {
    const stuck = await seeded('stuck.bin', 2, { metadata: { info: Buffer.alloc(0), refuse: 'ignore' } });
    const good = await seeded('good.bin', 4);
    const out = path.join(dir, 'out');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const term = fakeTerminal();
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /or drop a \.torrent file on this window/);

    term.type('a');
    await until(term, /Add a torrent/);
    term.type(paste(magnetOf(stuck, 'stuck.bin')));
    term.type('\x1b[B\x15' + out); // the save folder: Ctrl+U, then another one
    term.type('\r\r'); // done, and Add
    await until(term, /^ Added #1 stuck\.bin, saving into /);
    expect(term.screen().join('\n')).not.toContain('Add a torrent');
    await until(term, /stuck\.bin[^\n]*\n {5}Getting details/);

    term.type('a');
    await until(term, /Add a torrent/);
    term.type(paste(magnetOf(good, 'good.bin')));
    term.type('\x1b[B\x15' + out + '\r\r');
    await until(term, /Added #2 good\.bin/);
    await until(term, /good\.bin[^\n]*\n {5}Finished/);
    expect(await fs.readFile(path.join(out, 'good.bin'))).toEqual(good.payload);

    // The same again: said in the dialog, which stays open.
    term.type('a');
    term.type(paste(magnetOf(good, 'good.bin')) + '\r');
    await until(term, /Already in your list: #2 good\.bin/);
    expect(term.screen().join('\n')).toContain('Add a torrent');
    term.type('\x1b');
    await waitFor(() => !term.screen().join('\n').includes('Add a torrent'), 5000, term.screen);
    term.type('q');
    expect(await exit).toBe(0);
  }, 40_000);

  it('pastes a 2 KiB magnet link into the add dialog without drawing wider than the terminal', async () => {
    await addPaused('kept.bin');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const term = fakeTerminal(60, 20);
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /kept\.bin/);
    term.type('a');
    const long = `magnet:?xt=urn:btih:${'ab'.repeat(20)}&dn=long&tr=${encodeURIComponent('http://127.0.0.1:1/announce?k=')}`.padEnd(2048, 'x');
    const data = paste(long);
    term.type(data.slice(0, 1000)); // in pieces, as a pseudo-terminal passes it on
    term.type(data.slice(1000));
    await until(term, /xxxx/);
    expect(fits(term, 60)).toBe(true);
    expect(term.written()).toMatch(/\x1b\[\d+;\d+H\x1b\[\?25h$/); // the cursor in the field
    term.type('\x1b');
    await waitFor(() => !term.screen().join('\n').includes('Add a torrent'), 5000, term.screen);
    expect(term.written()).toMatch(/\x1b\[\?25l[^]*$/);
    term.type('q');
    expect(await exit).toBe(0);
  }, 30_000);

  it('pauses with p, keeping the partial download, also after the daemon restarts', async () => {
    const slow = await seeded('slow.bin', 40, { blockEveryMs: 100 });
    expect(await main(['add', slow.file, '-o', dir, '--home', home], captureIO())).toBe(0);
    const term = fakeTerminal();
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /slow\.bin[^\n]*\n {5}━*─+ +[1-9]\d?% /); // some of it
    term.type('p');
    await until(term, /^ Paused #1 slow\.bin$/);
    await until(term, /slow\.bin[^\n]*\n {5}Paused/);
    term.type('q');
    expect(await exit).toBe(0);

    expect(await main(['daemon', 'stop', '--home', home], captureIO())).toBe(0);
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const io = captureIO();
    expect(await main(['list', '--json', '--home', home], io)).toBe(0);
    const [t] = JSON.parse(io.out());
    expect(t).toMatchObject({ state: 'paused', desired: 'paused' });
    expect(t.doneBytes).toBeGreaterThan(0);
    expect(await fs.stat(path.join(dir, 'slow.bin.part'))).toBeDefined();

    // And p again resumes it.
    const again = fakeTerminal();
    const exit2 = openIn(again, ['dashboard', '--no-color']);
    await until(again, /slow\.bin[^\n]*\n {5}Paused/);
    again.type('p');
    await until(again, /^ Resumed #1 slow\.bin$/);
    again.type('q');
    expect(await exit2).toBe(0);
  }, 40_000);

  it('removes with d: files kept by default, or only that torrent\'s files deleted after a second answer', async () => {
    const a = await seeded('a.bin', 2);
    const b = await seeded('b.bin', 2);
    expect(await main(['add', a.file, b.file, '-o', dir, '--home', home], captureIO())).toBe(0);
    const neighbour = path.join(dir, 'neighbour.txt');
    await fs.writeFile(neighbour, 'not a torrent');
    const term = fakeTerminal();
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /a\.bin[^\n]*\n {5}Finished/);
    await until(term, /b\.bin[^\n]*\n {5}Finished/);

    term.type('d');
    await until(term, /Remove "a\.bin"\?/);
    await until(term, /Delete the files too \(32\.8 KB\)/);
    await until(term, / {4}in \/.*a\.bin/);
    term.type('\r'); // keep the files
    await until(term, /^ Removed #1 a\.bin; its files are still in /);
    expect(await fs.readFile(path.join(dir, 'a.bin'))).toEqual(a.payload);

    await until(term, /❯ . b\.bin/);
    term.type('\x1b[3~'); // Delete
    await until(term, /Remove "b\.bin"\?/);
    term.type('\x1b[B\r');
    await until(term, /No, keep them/);
    term.type('\r'); // No: back, nothing deleted
    await until(term, /Remove "b\.bin"\?/);
    expect(await fs.readFile(path.join(dir, 'b.bin'))).toEqual(b.payload);
    term.type('\r');
    await until(term, /No, keep them/);
    term.type('\x1b[B\r'); // Yes
    await until(term, /^ Removed #1 b\.bin; deleted its files \(32\.8 KB\)$/); // #1 now that a.bin is gone
    await expect(fs.access(path.join(dir, 'b.bin'))).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, 'a.bin'))).toEqual(a.payload);
    expect(await fs.readFile(neighbour, 'utf8')).toBe('not a torrent');
    await until(term, /Nothing here yet/);
    term.type('q');
    expect(await exit).toBe(0);
  }, 40_000);

  it('changes the save folder for the next add, and restarts the daemon when a setting needs it (Story 56)', async () => {
    const DOWN = '\x1b[B';
    const files = path.join(dir, 'files');
    const good = await seeded('good.bin', 2);
    await addPaused('kept.bin');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const before = await daemonInfo(home);
    const term = fakeTerminal();
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /kept\.bin/);
    term.type(',');
    await until(term, /❯ Save folder/);
    term.type(`\x15\x0b${files}${DOWN}250${DOWN}${DOWN}${DOWN}${DOWN}\r`);
    await until(term, /A restart is needed for the upload limit\./);
    expect(JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8'))).toEqual({ port: 0, udp: false, peerTimeout: 5, downloadDir: files, uploadLimit: 250 });
    term.type('\r');
    await until(term, /^ Restarted with the new settings\./);
    const after = await daemonInfo(home);
    expect(after?.pid).not.toBe(before?.pid);
    expect(after?.settings.uploadLimit).toBe(250);
    await until(term, /kept\.bin[^\n]*\n {5}Paused/);

    term.type('a');
    await until(term, /Save in +\S*files/);
    term.type(paste(good.file) + '\r');
    await until(term, /good\.bin[^\n]*\n {5}Finished/);
    expect(await fs.readFile(path.join(files, 'good.bin'))).toEqual(good.payload);
    term.type('q');
    expect(await exit).toBe(0);
  }, 40_000);

  it('does everything with arrows, Tab, Enter, Esc and typed text only (Story 54)', async () => {
    const DOWN = '\x1b[B';
    const slow = await seeded('slow.bin', 40, { blockEveryMs: 100 });
    await addPaused('kept.bin');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const term = fakeTerminal();
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /❯ . kept\.bin/);
    term.type('\x1b'); // doesn't leave

    // Add: the line below the list, then a typed path, and Tab to the folder and the button.
    term.type(`${DOWN}\r`);
    await until(term, /┌─ Add a torrent/);
    term.type(slow.file);
    await until(term, /✓ slow\.bin · 655\.4 KB/);
    term.type('\t');
    await until(term, /❯ Save in/);
    term.type(`\r\x15${dir}\r`);
    await until(term, /❯ \[ Add \]/);
    term.type('\r');
    await until(term, /Added #2 slow\.bin/);

    // Pause and resume, on its page.
    await until(term, /slow\.bin[^\n]*\n {5}━*─+ +\d+% /);
    term.type(DOWN); // from the line to add one: stays there, as the last
    term.type('\x1b[A');
    await until(term, /❯ . slow\.bin/);
    term.type('\r');
    await until(term, /❯ Pause/);
    term.type('\r');
    await until(term, /^ Paused #2 slow\.bin$/);
    await until(term, /❯ Resume/);
    term.type('\r');
    await until(term, /^ Resumed #2 slow\.bin$/);
    await until(term, /❯ Pause/);

    // Open folder: only chosen here, as a test shouldn't open windows. Then remove.
    term.type(DOWN);
    await until(term, /❯ Open folder/);
    term.type(`${DOWN}\r`);
    await until(term, /❯ Remove from the list \(keep the files\)/);
    term.type('\r');
    await until(term, /^ Removed #2 slow\.bin/);
    await until(term, /kept\.bin/);
    term.type('q');
    expect(await exit).toBe(0);
  }, 40_000);

  it('pauses and resumes everything with P and R, and says the queue keys need a newer daemon', async () => {
    await addPaused('one.bin', 'two.bin');
    expect(await main(['daemon', 'start', '--home', home], captureIO())).toBe(0);
    const term = fakeTerminal(120, 30);
    const exit = openIn(term, ['dashboard', '--no-color']);
    await until(term, /two\.bin/);
    term.type('P');
    await until(term, /^ Nothing to pause: every torrent is paused or finished\.$/);
    term.type('R');
    await until(term, /Resume 2 torrents\?/);
    term.type('\r');
    await until(term, /^ Resumed 2 torrents\.$/);
    await waitFor(() => !term.screen().some((line) => / Paused$/.test(line)), 10_000, term.screen);
    term.type('P');
    await until(term, /Pause 2 torrents\?/);
    term.type('\r');
    await until(term, /^ Paused 2 torrents\.$/);
    for (const key of ['+', '-', 'F']) {
      term.type(key);
      // Story 45's queue, or this message where the daemon doesn't have it yet.
      await until(term, /^ (Changing the order isn't available in this version\.|#1 one\.bin now comes (sooner|later)\.|Starting #1 one\.bin now.*)$/);
    }
    term.type('q');
    expect(await exit).toBe(0);
  }, 30_000);
});
