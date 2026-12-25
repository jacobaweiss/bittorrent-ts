import { rmSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ensureStateHome, statePaths } from './paths';
import { errorMessage, FAILURE_CODES, FailureCode } from './errors';
import type { RecordedFile } from './output-files';

/** The library format this build writes. A newer one is refused, never overwritten. */
export const LIBRARY_VERSION = 1;

export type Desired = 'running' | 'paused';

/** Where a torrent comes from. A `.torrent` is copied to `torrents/<info hash>.torrent`. */
export type LibrarySource = { kind: 'torrent' } | { kind: 'magnet'; uri: string };

/** Totals over every run. */
export interface LibraryTotals {
  downloadedBytes: number;
  uploadedBytes: number;
  activeSeconds: number;
}

/** One torrent the user added. */
export interface LibraryEntry {
  /** 40 lowercase hex characters, the key. */
  infoHash: string;
  /** As the torrent gives it: untrusted, clean it with `printable()` before printing. */
  name: string;
  /** ISO time. */
  addedAt: string;
  completedAt?: string;
  source: LibrarySource;
  /** Absolute: the torrent is saved inside it. */
  outputDir: string;
  /** Absolute: the file, or the root directory of a multi-file torrent, once known. */
  outputPath?: string;
  /** What the user asked for. Whether it actually runs isn't saved. */
  desired: Desired;
  /** Bytes, once the metadata is known. */
  size?: number;
  /** Verified bytes on disk when last seen. */
  doneBytes: number;
  totals: LibraryTotals;
  /** `code` is missing when the kind isn't known, and from before Story 55. */
  lastError?: { message: string; code?: FailureCode; at: string };
  options: { seed: boolean };
  /** Each file's size and modification time when it was completed: unchanged files aren't checked again. */
  completedFiles?: RecordedFile[];
  /** The finished files are gone. Nothing runs, and nothing is recreated, until the user resumes it. */
  missingFiles?: true;
  /** The user forced it to start: it runs whatever the queue's limits, until paused. */
  forced?: true;
}

export interface Library {
  version: number;
  torrents: LibraryEntry[];
}

export function emptyLibrary(): Library {
  return { version: LIBRARY_VERSION, torrents: [] };
}

export interface NewEntry {
  infoHash: string;
  name: string;
  source: LibrarySource;
  outputDir: string;
  paused?: boolean;
  seed?: boolean;
  size?: number;
  now?: Date;
}

export function newEntry({ infoHash, name, source, outputDir, paused, seed, size, now = new Date() }: NewEntry): LibraryEntry {
  return {
    infoHash: infoHash.toLowerCase(),
    name,
    addedAt: now.toISOString(),
    source,
    outputDir,
    desired: paused ? 'paused' : 'running',
    ...(size !== undefined && { size }),
    doneBytes: 0,
    totals: { downloadedBytes: 0, uploadedBytes: 0, activeSeconds: 0 },
    options: { seed: seed === true },
  };
}

export class AlreadyInLibraryError extends Error {
  constructor(readonly entry: LibraryEntry) {
    super(`Already in the library: ${entry.name}`);
  }
}

/** Adds a torrent at the end. The same info hash twice is refused, whatever the sources. */
export function addEntry(library: Library, entry: LibraryEntry): Library {
  const existing = library.torrents.find((t) => t.infoHash === entry.infoHash);
  if (existing) {
    throw new AlreadyInLibraryError(existing);
  }
  return { ...library, torrents: [...library.torrents, entry] };
}

export function removeEntry(library: Library, infoHash: string): Library {
  return { ...library, torrents: library.torrents.filter((t) => t.infoHash !== infoHash) };
}

/** Changes one entry; unknown info hashes leave the library as it is. */
export function updateEntry(library: Library, infoHash: string, change: (entry: LibraryEntry) => LibraryEntry): Library {
  return { ...library, torrents: library.torrents.map((t) => (t.infoHash === infoHash ? change(t) : t)) };
}

/** Pausing also ends a forced start: once resumed, it waits its turn like the others. */
export function setDesired(library: Library, infoHash: string, desired: Desired): Library {
  return updateEntry(library, infoHash, ({ forced, ...t }) => ({ ...t, desired, ...(desired === 'running' && forced && { forced }) }));
}

export type QueueMove = 'top' | 'up' | 'down' | 'bottom';
export const QUEUE_MOVES: readonly QueueMove[] = ['top', 'up', 'down', 'bottom'];

/**
 * Moves a torrent in the library's order, which is the queue's order and the
 * numbering of `list`: to either end, or one place up or down.
 */
export function moveEntry(library: Library, infoHash: string, move: QueueMove): Library {
  const torrents = [...library.torrents];
  const from = torrents.findIndex((t) => t.infoHash === infoHash);
  if (from < 0) return library;
  const last = torrents.length - 1;
  const to = move === 'top' ? 0 : move === 'bottom' ? last : Math.min(last, Math.max(0, from + (move === 'up' ? -1 : 1)));
  const [entry] = torrents.splice(from, 1);
  torrents.splice(to, 0, entry as LibraryEntry);
  return { ...library, torrents };
}

/** Adds one run's numbers to the totals. */
export function recordTotals(library: Library, infoHash: string, run: Partial<LibraryTotals>): Library {
  return updateEntry(library, infoHash, (t) => ({
    ...t,
    totals: {
      downloadedBytes: t.totals.downloadedBytes + (run.downloadedBytes ?? 0),
      uploadedBytes: t.totals.uploadedBytes + (run.uploadedBytes ?? 0),
      activeSeconds: t.totals.activeSeconds + (run.activeSeconds ?? 0),
    },
  }));
}

export type Lookup<T extends { infoHash: string } = LibraryEntry> =
  | { found: T; number: number }
  | { error: 'not-found' | 'ambiguous' | 'invalid'; matches: T[] };

/**
 * Finds a torrent by its number in the list (from 1), its info hash, or a
 * unique prefix of it of at least 4 hex characters. A number wins over a
 * prefix made only of digits.
 */
export function findEntry<T extends { infoHash: string }>(library: { torrents: readonly T[] }, id: string): Lookup<T> {
  const { torrents } = library;
  const trimmed = id.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    const entry = torrents[n - 1];
    if (n >= 1 && entry) {
      return { found: entry, number: n };
    }
  }
  if (!/^[0-9a-f]{4,40}$/.test(trimmed)) {
    return { error: /^\d+$/.test(trimmed) ? 'not-found' : 'invalid', matches: [] };
  }
  const matches = torrents.filter((t) => t.infoHash.startsWith(trimmed));
  const [only] = matches;
  if (matches.length === 1 && only) {
    return { found: only, number: torrents.indexOf(only) + 1 };
  }
  return { error: matches.length === 0 ? 'not-found' : 'ambiguous', matches };
}

/** Says why `findEntry` found nothing, in a sentence. */
export function describeLookupError(id: string, lookup: { error: 'not-found' | 'ambiguous' | 'invalid'; matches: readonly unknown[] }): string {
  switch (lookup.error) {
    case 'invalid':
      return `"${id}" is not a torrent number or info hash`;
    case 'not-found':
      return `No torrent "${id}" in the library`;
    case 'ambiguous':
      return `"${id}" matches ${lookup.matches.length} torrents; type more of the info hash`;
  }
}

// ---------------------------------------------------------------------------
// Reading what's on disk. Anything in the file may be damaged or edited by hand.

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const isCleanPath = (v: unknown): v is string => typeof v === 'string' && path.isAbsolute(v) && !/[\u0000-\u001f]/.test(v);

/** Checks one entry from disk; returns why it can't be used, or the entry. */
export function parseEntry(raw: unknown): LibraryEntry | string {
  if (!isRecord(raw)) return 'not an object';
  const { infoHash, name, addedAt, completedAt, source, outputDir, outputPath, desired, size, doneBytes, totals, lastError, options } = raw;
  const { completedFiles, missingFiles, forced } = raw;
  if (typeof infoHash !== 'string' || !/^[0-9a-f]{40}$/.test(infoHash)) return 'bad info hash';
  if (typeof name !== 'string') return 'bad name';
  if (!isTime(addedAt)) return 'bad addedAt';
  if (completedAt !== undefined && !isTime(completedAt)) return 'bad completedAt';
  let parsedSource: LibrarySource;
  if (isRecord(source) && source['kind'] === 'torrent') {
    parsedSource = { kind: 'torrent' };
  } else if (isRecord(source) && source['kind'] === 'magnet' && typeof source['uri'] === 'string' && source['uri'].startsWith('magnet:')) {
    parsedSource = { kind: 'magnet', uri: source['uri'] };
  } else {
    return 'bad source';
  }
  if (!isCleanPath(outputDir)) return 'bad outputDir';
  if (outputPath !== undefined && !isCleanPath(outputPath)) return 'bad outputPath';
  if (desired !== 'running' && desired !== 'paused') return 'bad desired';
  if (size !== undefined && !isCount(size)) return 'bad size';
  if (!isCount(doneBytes)) return 'bad doneBytes';
  if (!isRecord(totals) || !isCount(totals['downloadedBytes']) || !isCount(totals['uploadedBytes']) || !isCount(totals['activeSeconds'])) {
    return 'bad totals';
  }
  if (lastError !== undefined && (!isRecord(lastError) || typeof lastError['message'] !== 'string' || !isTime(lastError['at']))) {
    return 'bad lastError';
  }
  if (!isRecord(options) || typeof options['seed'] !== 'boolean') return 'bad options';
  return {
    infoHash,
    name,
    addedAt,
    ...(completedAt !== undefined && { completedAt }),
    source: parsedSource,
    outputDir,
    ...(outputPath !== undefined && { outputPath }),
    desired,
    ...(size !== undefined && { size }),
    doneBytes,
    totals: { downloadedBytes: totals['downloadedBytes'], uploadedBytes: totals['uploadedBytes'], activeSeconds: totals['activeSeconds'] },
    ...(lastError !== undefined && { lastError: {
        message: lastError['message'] as string,
        ...(FAILURE_CODES.includes(lastError['code'] as FailureCode) && { code: lastError['code'] as FailureCode }),
        at: lastError['at'] as string,
      } }),
    options: { seed: options['seed'] },
    // Only a shortcut: if it's damaged, the files are checked again.
    ...(isRecordedFiles(completedFiles) && { completedFiles }),
    ...(missingFiles === true && { missingFiles }),
    ...(forced === true && { forced }),
  };
}

function isRecordedFiles(v: unknown): v is RecordedFile[] {
  return (
    Array.isArray(v) &&
    v.every((f) => isRecord(f) && typeof f['path'] === 'string' && isCount(f['size']) && typeof f['mtimeMs'] === 'number' && Number.isFinite(f['mtimeMs']))
  );
}

export class LibraryTooNewError extends Error {}

/** Parses a library file. Bad entries are skipped and described in `warnings`. */
export function parseLibrary(text: string): { library: Library; warnings: string[] } {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !isCount(raw['version']) || !Array.isArray(raw['torrents'])) {
    throw new Error('not a library file');
  }
  if (raw['version'] > LIBRARY_VERSION) {
    throw new LibraryTooNewError(
      `The library was written by a newer version of bittorrent-ts (format ${raw['version']}); upgrade to use it`,
    );
  }
  const warnings: string[] = [];
  const torrents: LibraryEntry[] = [];
  raw['torrents'].forEach((item: unknown, i) => {
    const entry = parseEntry(item);
    if (typeof entry === 'string') {
      warnings.push(`Skipped torrent ${i + 1} in the library: ${entry}`);
    } else if (torrents.some((t) => t.infoHash === entry.infoHash)) {
      warnings.push(`Skipped torrent ${i + 1} in the library: listed twice`);
    } else {
      torrents.push(entry);
    }
  });
  return { library: { version: LIBRARY_VERSION, torrents }, warnings };
}

const isMissing = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'ENOENT';

/** Reads and writes the library in a state directory. */
export class LibraryStore {
  readonly paths: ReturnType<typeof statePaths>;

  constructor(readonly home: string) {
    this.paths = statePaths(home);
  }

  /**
   * Loads the library: an empty one if there's none yet, or the backup if the
   * file is damaged. Throws rather than lose torrents: when neither can be
   * read, and when the file is from a newer version.
   */
  async load(): Promise<{ library: Library; warnings: string[] }> {
    let text: string;
    try {
      text = await fs.readFile(this.paths.library, 'utf8');
    } catch (err) {
      if (!isMissing(err)) throw err;
      const backup = await this.loadBackup();
      return backup
        ? { ...backup, warnings: ['library.json was missing, so its backup was used', ...backup.warnings] }
        : { library: emptyLibrary(), warnings: [] };
    }
    try {
      return parseLibrary(text);
    } catch (err) {
      if (err instanceof LibraryTooNewError) throw err;
      const backup = await this.loadBackup();
      if (!backup) {
        throw new Error(
          `${this.paths.library} is damaged (${errorMessage(err)}) and has no backup. ` +
            'Fix it, or move it away to start with an empty library.',
        );
      }
      return { ...backup, warnings: ['library.json is damaged, so its backup was used; the last change may be lost', ...backup.warnings] };
    }
  }

  private async loadBackup(): Promise<{ library: Library; warnings: string[] } | undefined> {
    let text: string;
    try {
      text = await fs.readFile(this.paths.libraryBackup, 'utf8');
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
    try {
      return parseLibrary(text);
    } catch (err) {
      if (err instanceof LibraryTooNewError) throw err;
      return undefined;
    }
  }

  /** Saves the library so that a crash at any moment leaves a readable file or its backup. */
  async save(library: Library): Promise<void> {
    await ensureStateHome(this.home);
    const text = `${JSON.stringify({ version: LIBRARY_VERSION, torrents: library.torrents }, null, 2)}\n`;
    const handle = await fs.open(this.paths.libraryTemp, 'w', 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.copyFile(this.paths.library, this.paths.libraryBackup).catch((err: unknown) => {
      if (!isMissing(err)) throw err;
    });
    await fs.rename(this.paths.libraryTemp, this.paths.library);
  }

  torrentFile(infoHash: string): string {
    return path.join(this.paths.torrents, `${infoHash}.torrent`);
  }

  async saveTorrentFile(infoHash: string, contents: Buffer): Promise<void> {
    await ensureStateHome(this.home);
    await fs.mkdir(this.paths.torrents, { recursive: true, mode: 0o700 });
    const target = this.torrentFile(infoHash);
    await fs.writeFile(`${target}.tmp`, contents, { mode: 0o600 });
    await fs.rename(`${target}.tmp`, target);
  }

  /** The saved `.torrent`, or undefined (a magnet link whose metadata hasn't arrived). */
  async readTorrentFile(infoHash: string): Promise<Buffer | undefined> {
    return fs.readFile(this.torrentFile(infoHash)).catch((err: unknown) => {
      if (isMissing(err)) return undefined;
      throw err;
    });
  }

  async removeTorrentFile(infoHash: string): Promise<void> {
    await fs.rm(this.torrentFile(infoHash), { force: true });
  }

  private bitfieldFile(infoHash: string): string {
    return path.join(this.paths.resume, `${infoHash}.bitfield`);
  }

  /** Saves which pieces a torrent has (a BEP 3 bitfield), for showing it while it doesn't run. */
  async saveBitfield(infoHash: string, bits: Buffer): Promise<void> {
    await ensureStateHome(this.home);
    await fs.mkdir(this.paths.resume, { recursive: true, mode: 0o700 });
    const target = this.bitfieldFile(infoHash);
    await fs.writeFile(`${target}.tmp`, bits, { mode: 0o600 });
    await fs.rename(`${target}.tmp`, target);
  }

  /** The saved bitfield, or undefined if there's none. Unchecked: compare its length with the piece count. */
  async readBitfield(infoHash: string): Promise<Buffer | undefined> {
    return fs.readFile(this.bitfieldFile(infoHash)).catch((err: unknown) => {
      if (isMissing(err)) return undefined;
      throw err;
    });
  }

  async removeBitfield(infoHash: string): Promise<void> {
    await fs.rm(this.bitfieldFile(infoHash), { force: true });
  }
}

// ---------------------------------------------------------------------------
// Only one process writes the library at a time: the daemon for as long as
// it runs, or a command for a moment while there's no daemon.

export interface Lock {
  release(): Promise<void>;
  /** For `process.on('exit')`, where nothing asynchronous runs. */
  releaseSync(): void;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === 'EPERM'; // exists, but someone else's
  }
}

/**
 * Takes the state directory's lock, or says which live process holds it. A
 * lock left by a process that died is taken over.
 */
export async function acquireLock(home: string): Promise<Lock | { heldBy: number }> {
  await ensureStateHome(home);
  const lockPath = statePaths(home).lock;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      let released = false;
      const releaseSync = (): void => {
        if (released) return;
        released = true;
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // nothing more can be done while exiting
        }
      };
      return {
        releaseSync,
        release: async () => {
          if (released) return;
          released = true;
          await fs.rm(lockPath, { force: true });
        },
      };
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
    }
    const text = await fs.readFile(lockPath, 'utf8').catch(() => undefined);
    if (text === undefined) continue; // just released
    const pid = Number(text.trim());
    if (Number.isSafeInteger(pid) && pid > 0 && (pid === process.pid || isAlive(pid))) {
      return { heldBy: pid };
    }
    if (text.trim() === '') {
      // Being written right now by the process that created it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const again = await fs.readFile(lockPath, 'utf8').catch(() => undefined);
      if (again === undefined || again.trim() !== '') continue;
    }
    await fs.rm(lockPath, { force: true }); // stale
  }
  throw new Error(`Could not take the lock ${lockPath}`);
}
