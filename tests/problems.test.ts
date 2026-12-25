/** Failures explained with a next step (Story 55). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { main } from '../src/cli';
import type { DaemonInfo } from '../src/daemon';
import { FAILURE_CODES, FailureCode, failureCode, FailureError, needsUser } from '../src/errors';
import { emptyLibrary, parseLibrary } from '../src/library';
import { renderList, renderShow } from '../src/list-view';
import { parseMagnetLink } from '../src/magnet';
import { PieceWriter } from '../src/piece-writer';
import { TorrentSummary } from '../src/summary';
import { PLAIN_THEME } from '../src/theme';
import { DashboardApp } from '../src/tui/dashboard-app';
import { ListView } from '../src/tui/list-view';
import { problemText, problemWords } from '../src/wording';
import { captureIO } from './helpers/io';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const RAW = 'Failed to write piece 12: ENOSPC: no space left on device, EACCES';
const INFO: DaemonInfo = { pid: 1, startedAt: new Date(NOW).toISOString(), home: '/h', log: '/h/l', settings: { port: 6881, dht: true, udp: true, mapPort: true }, counts: {} };

const failed = (number: number, extra: Partial<TorrentSummary> = {}): TorrentSummary => ({
  number,
  infoHash: String(number).padStart(40, '0'),
  name: `file-${number}.iso`,
  state: 'failed',
  desired: 'running',
  seed: false,
  source: 'torrent',
  size: 1000,
  doneBytes: 100,
  downloadSpeed: 0,
  uploadSpeed: 0,
  downloadedBytes: 100,
  uploadedBytes: 0,
  activeSeconds: 60,
  outputDir: '/d',
  addedAt: '2026-12-21T10:00:00Z',
  error: RAW,
  ...extra,
});

function app(torrents: TorrentSummary[]): DashboardApp {
  const dash = new DashboardApp({ home: '/h', input: {} as never, output: {} as never, theme: PLAIN_THEME }, new ListView());
  dash.connected(INFO, '1.0.0');
  dash.torrents(torrents);
  return dash;
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-problems-'));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

it.each(FAILURE_CODES)('explains %s in plain words, whole, on the list, and keeps the original in the details', (errorCode: FailureCode) => {
  const t = failed(1, { errorCode });
  const { what, todo } = problemWords(t, 'press p');
  expect(what).not.toMatch(/ENOSPC|EACCES|piece/);
  expect(todo).toBeDefined();
  for (const height of [24, 7]) { // roomy, and one line per torrent
    const screen = app([t]).render(80, height, NOW).join('\n');
    expect(screen).not.toMatch(/ENOSPC|EACCES|piece \d/);
    expect(screen).toContain(what);
    if (height === 24) expect(screen).toContain(todo);
  }
  const list = renderList([t], { theme: PLAIN_THEME, width: 100, now: NOW }).join('\n');
  expect(list).toContain(what);
  expect(list).not.toMatch(/ENOSPC/);
  const show = renderShow(t as never, { theme: PLAIN_THEME, width: 100, now: NOW }).join('\n');
  expect(show).toContain(what);
  expect(show).toContain(RAW);
});

it('says when there is nothing to do, and shows an unknown error as it is', () => {
  expect(problemText(problemWords({ errorCode: 'nobody-found', retryAt: '2026-12-21T12:05:00Z' }, 'press p'))).toBe('Nobody is sharing this right now. Nothing to do: it tries again by itself.');
  expect(problemText(problemWords({ errorCode: 'disk-full' }, 'press p'))).toBe('Your disk is full. Free up some space, then press p to try again.');
  expect(problemText(problemWords({ error: 'odd\nmore' }, 'press p'))).toBe('Something went wrong: odd');
});

it('leaves technical log lines out of the status line', () => {
  const dash = app([failed(1, { errorCode: 'disk-full' }), failed(2, { state: 'paused' })]);
  dash.handleKey('down');
  dash.warning({ time: new Date(NOW).toISOString(), level: 'warning', message: `Failed: ${RAW}`, technical: true });
  expect(dash.render(80, 24, NOW).join('\n')).not.toMatch(/ENOSPC/);
  dash.warning({ time: new Date(NOW).toISOString(), level: 'warning', message: 'Something to know' });
  expect(dash.render(80, 24, NOW).join('\n')).toContain('Something to know');
});

describe('failure codes', () => {
  /** What decided whether to try again before there were codes. */
  const BEFORE =
    /ENOSPC|EACCES|EPERM|EROFS|no space|permission denied|read-only|already exists|not created by this client|partial download of another torrent|Could not load torrent file|Could not use the torrent's metadata|is saved to .* too/i;
  const sameAsBefore = (err: Error, code: FailureCode | undefined): void => {
    expect(failureCode(err)).toBe(code);
    expect(needsUser(failureCode(err))).toBe(BEFORE.test(err.message));
  };
  const system = (code: string): Error => Object.assign(new Error(`${code}: it failed, write`), { code });
  const thrown = (run: () => Promise<unknown>): Promise<Error> => run().then(() => { throw new Error('nothing was thrown'); }, (err: Error) => err);

  it('come from system errors, also through the error that wraps them', () => {
    for (const [code, failure] of [['ENOSPC', 'disk-full'], ['EACCES', 'no-permission'], ['EPERM', 'no-permission'], ['EROFS', 'no-permission'], ['ENOENT', 'folder-missing'], ['EIO', undefined]] as const) {
      sameAsBefore(system(code), failure);
      sameAsBefore(new Error(`Failed to write piece 3: ${system(code).message}`, { cause: system(code) }), failure);
    }
    sameAsBefore(new FailureError('nobody-found', 'All trackers failed'), 'nobody-found');
    expect(failureCode('text')).toBeUndefined();
  });

  it('come from the real writer, for names taken and folders that cannot be written', async () => {
    const open = (name: string) => () => PieceWriter.open(path.join(dir, name), { totalLength: 10, pieceLength: 10, infoHash: crypto.randomBytes(20) });
    await fs.writeFile(path.join(dir, 'a.bin.part'), 'mine');
    sameAsBefore(await thrown(open('a.bin')), 'name-taken');
    if (process.getuid?.() !== 0 && process.platform !== 'win32') {
      await fs.mkdir(path.join(dir, 'locked'), { mode: 0o555 });
      sameAsBefore(await thrown(open('locked/b.bin')), 'no-permission');
    }
  });

  it('come with bad links', async () => {
    expect(failureCode(await thrown(async () => parseMagnetLink('magnet:?dn=x')))).toBe('bad-link');
  });

  it('are kept in the library, where older and unknown ones still load', () => {
    const at = '2026-12-21T10:00:00.000Z';
    const entry = (hash: string, lastError: object) => ({
      infoHash: hash.repeat(40), name: 'x', addedAt: at, source: { kind: 'torrent' }, outputDir: '/d', desired: 'running', doneBytes: 0,
      totals: { downloadedBytes: 0, uploadedBytes: 0, activeSeconds: 0 }, lastError, options: { seed: false },
    });
    const text = JSON.stringify({ ...emptyLibrary(), torrents: [entry('a', { message: 'old', at }), entry('b', { message: 'new', code: 'disk-full', at }), entry('c', { message: 'later', code: 'from-the-future', at })] });
    const { library, warnings } = parseLibrary(text);
    expect(warnings).toEqual([]);
    expect(library.torrents.map((t) => t.lastError)).toEqual([{ message: 'old', at }, { message: 'new', code: 'disk-full', at }, { message: 'later', at }]);
  });
});

it('reports a missing file before any live view is drawn', async () => {
  const io = captureIO(true);
  expect(await main([path.join(dir, 'nope.torrent')], io)).toBe(1);
  expect(io.out()).toBe('');
  expect(io.err()).toMatch(/^Error: The \.torrent file can't be opened\. Check its name and folder\.\n {2}Details: .*nope\.torrent": file not found\n$/);
});
