import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  acquireLock,
  addEntry,
  AlreadyInLibraryError,
  describeLookupError,
  emptyLibrary,
  findEntry,
  LIBRARY_VERSION,
  LibraryStore,
  LibraryTooNewError,
  newEntry,
  parseLibrary,
  recordTotals,
  removeEntry,
  setDesired,
} from '../src/library';
import { defaultStateHome } from '../src/paths';

const HASH_A = 'a'.repeat(40);
const HASH_B = 'ab12' + '0'.repeat(36);
const HASH_C = 'ab34' + '0'.repeat(36);

function entry(infoHash: string, name = 'file.iso') {
  return newEntry({ infoHash, name, source: { kind: 'torrent' }, outputDir: '/downloads', now: new Date('2026-12-21T10:00:00Z') });
}

describe('library entries', () => {
  it('adds, pauses, records totals, and removes', () => {
    let lib = addEntry(emptyLibrary(), entry(HASH_A));
    expect(lib.torrents[0]).toMatchObject({ desired: 'running', doneBytes: 0, options: { seed: false }, addedAt: '2026-12-21T10:00:00.000Z' });
    lib = setDesired(lib, HASH_A, 'paused');
    expect(lib.torrents[0]?.desired).toBe('paused');
    lib = recordTotals(recordTotals(lib, HASH_A, { uploadedBytes: 10, activeSeconds: 5 }), HASH_A, { uploadedBytes: 5, downloadedBytes: 7 });
    expect(lib.torrents[0]?.totals).toEqual({ downloadedBytes: 7, uploadedBytes: 15, activeSeconds: 5 });
    expect(removeEntry(lib, HASH_A).torrents).toEqual([]);
  });

  it('refuses the same info hash twice, whatever the source', () => {
    const lib = addEntry(emptyLibrary(), entry(HASH_A));
    const magnet = newEntry({ infoHash: HASH_A.toUpperCase(), name: 'x', source: { kind: 'magnet', uri: 'magnet:?xt=urn:btih:' + HASH_A }, outputDir: '/d' });
    expect(() => addEntry(lib, magnet)).toThrow(AlreadyInLibraryError);
  });

  it('finds a torrent by number, full hash, or unique prefix', () => {
    const lib = [HASH_A, HASH_B, HASH_C].reduce((l, h) => addEntry(l, entry(h)), emptyLibrary());
    expect(findEntry(lib, '2')).toMatchObject({ found: { infoHash: HASH_B }, number: 2 });
    expect(findEntry(lib, HASH_C.toUpperCase())).toMatchObject({ found: { infoHash: HASH_C }, number: 3 });
    expect(findEntry(lib, 'aaaa')).toMatchObject({ found: { infoHash: HASH_A }, number: 1 });
    expect(findEntry(lib, 'ab1')).toMatchObject({ error: 'invalid' }); // too short to be a prefix
    expect(findEntry(lib, 'ab12')).toMatchObject({ found: { infoHash: HASH_B } });
    const prefix = findEntry({ ...lib, torrents: [entry('abcd' + '1'.repeat(36)), entry('abcd' + '2'.repeat(36))] }, 'abcd');
    expect(prefix).toMatchObject({ error: 'ambiguous' });
    if ('error' in prefix) {
      expect(describeLookupError('abcd', prefix)).toBe('"abcd" matches 2 torrents; type more of the info hash');
    }
    expect(findEntry(lib, '9')).toMatchObject({ error: 'not-found' });
    expect(findEntry(lib, 'ffff')).toMatchObject({ error: 'not-found' });
    expect(findEntry(lib, 'ubuntu')).toMatchObject({ error: 'invalid' });
  });
});

describe('parseLibrary', () => {
  it('skips damaged or duplicate entries with a warning', () => {
    const good = entry(HASH_A);
    const text = JSON.stringify({
      version: 1,
      torrents: [good, { ...good }, { ...entry(HASH_B), outputDir: 'relative/path' }, { ...entry(HASH_C), doneBytes: -1 }, 'junk'],
    });
    const { library, warnings } = parseLibrary(text);
    expect(library.torrents).toEqual([good]);
    expect(warnings).toEqual([
      'Skipped torrent 2 in the library: listed twice',
      'Skipped torrent 3 in the library: bad outputDir',
      'Skipped torrent 4 in the library: bad doneBytes',
      'Skipped torrent 5 in the library: not an object',
    ]);
  });

  it('keeps the finished files and whether they are missing, dropping only a damaged record of them', () => {
    const completedFiles = [{ path: 'a/b.bin', size: 10, mtimeMs: 1766311200000.25 }];
    const finished = { ...entry(HASH_A), completedAt: '2026-12-21T11:00:00.000Z', completedFiles, missingFiles: true as const };
    const damaged = { ...entry(HASH_B), completedFiles: [{ path: 'x', size: -1, mtimeMs: 0 }], missingFiles: 'yes' };
    const { library, warnings } = parseLibrary(JSON.stringify({ version: 1, torrents: [finished, damaged] }));
    expect(library.torrents).toEqual([finished, entry(HASH_B)]);
    expect(warnings).toEqual([]);
  });

  it('refuses a library from a newer version', () => {
    expect(() => parseLibrary(JSON.stringify({ version: LIBRARY_VERSION + 1, torrents: [] }))).toThrow(LibraryTooNewError);
  });
});

describe('LibraryStore', () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-lib-'));
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it('starts empty, and saves and loads the library', async () => {
    const store = new LibraryStore(home);
    expect(await store.load()).toEqual({ library: emptyLibrary(), warnings: [] });
    const lib = addEntry(emptyLibrary(), entry(HASH_A));
    await store.save(lib);
    expect((await store.load()).library).toEqual(lib);
    expect(await fs.readdir(home)).toEqual(['library.json']);
  });

  it('uses the backup when the file was cut short, losing only the last change', async () => {
    const store = new LibraryStore(home);
    const one = addEntry(emptyLibrary(), entry(HASH_A));
    await store.save(one);
    await store.save(addEntry(one, entry(HASH_B)));
    const full = await fs.readFile(store.paths.library, 'utf8');
    await fs.writeFile(store.paths.library, full.slice(0, full.length / 2));
    const { library, warnings } = await store.load();
    expect(library).toEqual(one);
    expect(warnings[0]).toMatch(/damaged, so its backup was used/);
  });

  it('refuses to start over when the file is damaged and there is no backup', async () => {
    const store = new LibraryStore(home);
    await fs.writeFile(store.paths.library, '{"version": 1, "torr');
    await expect(store.load()).rejects.toThrow(/is damaged .* and has no backup/);
    expect(await fs.readFile(store.paths.library, 'utf8')).toBe('{"version": 1, "torr');
  });

  it('leaves a library from a newer version untouched', async () => {
    const store = new LibraryStore(home);
    const text = JSON.stringify({ version: 99, torrents: [] });
    await fs.writeFile(store.paths.library, text);
    await expect(store.load()).rejects.toThrow(/newer version/);
    expect(await fs.readFile(store.paths.library, 'utf8')).toBe(text);
  });

  it('keeps a copy of each .torrent', async () => {
    const store = new LibraryStore(home);
    expect(await store.readTorrentFile(HASH_A)).toBeUndefined();
    await store.saveTorrentFile(HASH_A, Buffer.from('d4:infod1:xi1eee'));
    expect((await store.readTorrentFile(HASH_A))?.toString()).toBe('d4:infod1:xi1eee');
    await store.removeTorrentFile(HASH_A);
    expect(await store.readTorrentFile(HASH_A)).toBeUndefined();
  });
});

describe('acquireLock', () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-lock-'));
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it('is held by one process at a time, and taken over from a dead one', async () => {
    const lock = await acquireLock(home);
    expect('release' in lock).toBe(true);
    expect(await acquireLock(home)).toEqual({ heldBy: process.pid });
    if ('release' in lock) await lock.release();

    await fs.writeFile(path.join(home, 'lock'), '999999999\n'); // no such process
    const again = await acquireLock(home);
    expect('release' in again).toBe(true);
    if ('release' in again) again.releaseSync();
    expect(await fs.readdir(home)).toEqual([]);
  });
});

describe('defaultStateHome', () => {
  it('follows BITTORRENT_TS_HOME, then each system’s convention', () => {
    expect(defaultStateHome({ env: { BITTORRENT_TS_HOME: '/tmp/x' }, platform: 'linux', homedir: '/h' })).toBe('/tmp/x');
    expect(defaultStateHome({ env: {}, platform: 'darwin', homedir: '/h' })).toBe('/h/Library/Application Support/bittorrent-ts');
    expect(defaultStateHome({ env: {}, platform: 'linux', homedir: '/h' })).toBe('/h/.local/state/bittorrent-ts');
    expect(defaultStateHome({ env: { XDG_STATE_HOME: '/s' }, platform: 'linux', homedir: '/h' })).toBe('/s/bittorrent-ts');
  });
});
