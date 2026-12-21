import * as fs from 'fs/promises';
import * as path from 'path';
import { encode } from './bencode';
import { Bitfield } from './bitfield';
import { ClientEvent, ClientOptions, downloadFromMagnetLink, downloadFromTorrentFile, resolveOutputPath } from './client';
import { ControlError } from './control';
import { DaemonLog } from './daemon-log';
import { openOutput } from './downloader';
import { FileLayout, FileProgress, validateFilePaths } from './file-layout';
import {
  addEntry,
  describeLookupError,
  findEntry,
  Library,
  LibraryEntry,
  LibraryStore,
  newEntry,
  recordTotals,
  removeEntry,
  setDesired,
  updateEntry,
} from './library';
import { PeerFailureSummary } from './line-output';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { MISSING_FILES, MissingOutputError, nameSome, outputFiles, recordFiles } from './output-files';
import { PART_SUFFIX } from './piece-writer';
import { deleteTorrentFiles, findTorrentFiles } from './remove-files';
import { TorrentSession } from './session';
import { FileDetail, isComplete, PiecesDetail, RunState, summarize, TorrentDetail, TorrentSummary } from './summary';
import { printable } from './theme';
import { parseTorrent, TorrentMetadata } from './torrent';
import { DEFAULT_PORT } from './tracker';
import { RateLimiter } from './uploader';
import { describeFileError, errorMessage } from './errors';
import { pathKey } from './paths';

/** How the daemon runs torrents: `config.json`, overridden by `daemon` flags. */
export interface DaemonSettings {
  /** The first torrent listens here, the next on the next port, and so on. 0: any. */
  port: number;
  dht: boolean;
  udp: boolean;
  mapPort: boolean;
  dhtBootstrap?: string[];
  /** KiB per second for all torrents together; 0 turns uploading off. */
  uploadLimit?: number;
  /** Seconds with no connected peer before a torrent fails. */
  peerTimeout?: number;
  /** Where `add` saves torrents when not told; default: the current directory of `add`. */
  downloadDir?: string;
}

/** The settings in a few words each, for `daemon status` and the dashboard. */
export function describeSettings(settings: Pick<DaemonSettings, 'port' | 'dht' | 'udp' | 'mapPort' | 'uploadLimit'>): string[] {
  const onOff = (on: boolean): string => (on ? 'on' : 'off');
  const limit = settings.uploadLimit === undefined ? 'none' : settings.uploadLimit === 0 ? 'no uploads' : `${settings.uploadLimit} KiB/s`;
  return [
    `Port ${settings.port === 0 ? 'any' : settings.port}`,
    `DHT ${onOff(settings.dht)}`,
    `UDP ${onOff(settings.udp)}`,
    `Port mapping ${onOff(settings.mapPort)}`,
    `Upload limit ${limit}`,
  ];
}

export const DEFAULT_SETTINGS: DaemonSettings = { port: DEFAULT_PORT, dht: true, udp: true, mapPort: true };

/** A failed torrent is tried again after these delays, then after the last one each time. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
/** Totals are saved to the library this often while torrents run. */
export const SAVE_INTERVAL_MS = 30_000;
/**
 * Bytes per second read while checking files, for all torrents together, so
 * that starting the daemon with many torrents to check doesn't saturate the disk.
 */
export const CHECK_RATE = 50 * 1024 * 1024;

/** Errors that trying again won't fix: the user has to do something first. */
const PERMANENT_ERROR =
  /ENOSPC|EACCES|EPERM|EROFS|no space|permission denied|read-only|already exists|not created by this client|partial download of another torrent|Could not load torrent file|Could not use the torrent's metadata|is saved to .* too/i;

/** Something a subscriber may want to hear about at once. */
export interface ManagerEvent {
  type: 'added' | 'removed' | 'changed';
  infoHash?: string;
}

export interface ManagerOptions {
  store: LibraryStore;
  library: Library;
  settings: DaemonSettings;
  log: DaemonLog;
  /** Only change the library, never run anything: for commands while the daemon isn't running. */
  offline?: boolean;
  retryDelaysMs?: readonly number[];
  saveIntervalMs?: number;
  /** Passed to every download (tests use it for short timeouts). */
  clientOptions?: Partial<ClientOptions>;
  /** Bytes per second; default `CHECK_RATE`. */
  checkRate?: number;
}

export interface AddRequest {
  /** An absolute `.torrent` path, or a magnet link. */
  source: string;
  /** Absolute. */
  outputDir: string;
  paused?: boolean;
  seed?: boolean;
}

export interface RemoveResult {
  /** What was deleted, with `deleteFiles`. */
  deleted?: { files: number; bytes: number };
}

interface Run extends RunState {
  done: Promise<void>;
  portOffset: number;
  retryTimer?: NodeJS.Timeout;
  /** When `pending.activeSeconds` was last brought up to date. */
  lastTick: number;
  /** Hash every piece of finished files, even if they look unchanged. */
  recheck?: boolean;
  /** Only checks the files of a paused torrent, then stops. */
  checkOnly?: boolean;
  /** Saving the finished files' sizes and times, once complete. */
  recording?: Promise<void>;
}

/** Whether the daemon runs it: wanted, and with something to do. A complete torrent runs only to seed. */
function shouldRun(entry: LibraryEntry): boolean {
  return entry.desired === 'running' && !entry.missingFiles && (!isComplete(entry) || entry.options.seed);
}

/** The entry of a finished torrent whose files are gone, made ready to download it all again. */
function startOver({ completedAt: _done, completedFiles: _files, missingFiles: _missing, ...rest }: LibraryEntry): LibraryEntry {
  return { ...rest, doneBytes: 0 };
}

function withoutCompletedFiles({ completedFiles: _, ...rest }: LibraryEntry): LibraryEntry {
  return rest;
}

/** A `.torrent` for metadata that came from peers, keeping the magnet link's trackers. */
function torrentFileFor(rawInfo: Buffer, trackers: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from('d')];
  if (trackers.length > 0) {
    parts.push(encode('announce'), encode(trackers[0]), encode('announce-list'), encode(trackers.map((t) => [t])));
  }
  parts.push(encode('info'), rawInfo, Buffer.from('e'));
  return Buffer.concat(parts);
}

/**
 * Runs the library's torrents, and keeps the library in step with what the
 * user asks for and what happens. Every change is saved before it's acted on.
 */
export class TorrentManager {
  private library: Library;
  private readonly runs = new Map<string, Run>();
  private readonly failures = new Map<string, number>();
  private readonly limiter: number | RateLimiter | undefined;
  private saveChain: Promise<void> = Promise.resolve();
  private dirty = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  private readonly listeners = new Set<(event: ManagerEvent) => void>();
  /** Parsed `.torrent`s, by info hash. */
  private readonly metadataCache = new Map<string, TorrentMetadata>();
  /** Saved bitfields read so far, by info hash; `null` if there is none. */
  private readonly bitfieldCache = new Map<string, Buffer | null>();
  /** Shared by every check, so that they never read faster than `CHECK_RATE` together. */
  private readonly checkLimiter: RateLimiter;

  constructor(private readonly options: ManagerOptions) {
    this.library = options.library;
    const limit = options.settings.uploadLimit;
    this.limiter = limit === undefined || limit === 0 ? limit : new RateLimiter(limit * 1024);
    this.checkLimiter = new RateLimiter(options.checkRate ?? CHECK_RATE);
  }

  get settings(): DaemonSettings {
    return this.options.settings;
  }

  /** Starts every torrent the user wants running. */
  start(): void {
    if (this.options.offline) return;
    for (const entry of this.library.torrents) {
      if (shouldRun(entry)) {
        this.startRun(entry);
      } else if (entry.completedAt !== undefined && !entry.missingFiles) {
        void this.noticeMissing(entry);
      }
    }
    this.saveTimer = setInterval(() => {
      this.runs.forEach((run, hash) => this.flushTotals(hash, run));
      void this.save();
    }, this.options.saveIntervalMs ?? SAVE_INTERVAL_MS);
  }

  /** Every torrent, in library order. */
  list(): TorrentSummary[] {
    return this.library.torrents.map((entry, i) => summarize(entry, i + 1, this.runs.get(entry.infoHash), !this.options.offline));
  }

  summary(infoHash: string): TorrentSummary {
    const i = this.library.torrents.findIndex((t) => t.infoHash === infoHash);
    const entry = this.library.torrents[i];
    if (!entry) throw new ControlError('not-found', `No torrent ${infoHash} in the library`);
    return summarize(entry, i + 1, this.runs.get(infoHash), !this.options.offline);
  }

  entries(): readonly LibraryEntry[] {
    return this.library.torrents;
  }

  /** The info hash for a number, hash or prefix the user typed. */
  resolve(id: string): string {
    const lookup = findEntry(this.library, id);
    if ('found' in lookup) return lookup.found.infoHash;
    throw new ControlError(lookup.error === 'ambiguous' ? 'ambiguous' : 'not-found', describeLookupError(id, lookup));
  }

  private entry(infoHash: string): LibraryEntry {
    const entry = this.library.torrents.find((t) => t.infoHash === infoHash);
    if (!entry) throw new ControlError('not-found', `No torrent ${infoHash} in the library`);
    return entry;
  }

  /** Whether `outputPath` is already used by another torrent in the library. */
  private clash(outputPath: string, infoHash: string): LibraryEntry | undefined {
    const key = pathKey(outputPath);
    return this.library.torrents.find((t) => t.infoHash !== infoHash && t.outputPath !== undefined && pathKey(t.outputPath) === key);
  }

  /** Adds a torrent and starts it, unless `paused`. An info hash already there is reported, not added again. */
  async add(request: AddRequest): Promise<{ summary: TorrentSummary; existed: boolean }> {
    const { source, outputDir } = request;
    let infoHash: string;
    let name: string;
    let size: number | undefined;
    let torrentFile: Buffer | undefined;
    let metadata: TorrentMetadata | undefined;
    if (isMagnetLink(source)) {
      let magnet;
      try {
        magnet = parseMagnetLink(source);
      } catch (err) {
        throw new ControlError('invalid', errorMessage(err));
      }
      infoHash = magnet.infoHashHex;
      name = magnet.displayName ?? '';
    } else {
      try {
        torrentFile = await fs.readFile(source);
        metadata = parseTorrent(torrentFile);
        if (metadata.isMultiFile) validateFilePaths(metadata.files);
      } catch (err) {
        throw new ControlError('invalid', `Could not load torrent file "${source}": ${describeFileError(err)}`);
      }
      infoHash = metadata.infoHashHex;
      name = metadata.name;
      size = metadata.length;
    }
    const existing = this.library.torrents.find((t) => t.infoHash === infoHash);
    if (existing) {
      return { summary: this.summary(infoHash), existed: true };
    }
    let outputPath: string | undefined;
    if (metadata) {
      try {
        outputPath = await resolveOutputPath(metadata.name, outputDir + path.sep, outputDir, { multiFile: metadata.isMultiFile });
      } catch (err) {
        throw new ControlError('invalid', errorMessage(err));
      }
      const other = this.clash(outputPath, infoHash);
      if (other) {
        throw new ControlError(
          'exists',
          `"${printable(other.name)}" in the library is saved to ${printable(outputPath)} too. Save this one elsewhere with -o <directory>`,
        );
      }
    }
    if (torrentFile) {
      await this.options.store.saveTorrentFile(infoHash, torrentFile);
    }
    const entry = {
      ...newEntry({
        infoHash,
        name,
        source: torrentFile ? { kind: 'torrent' as const } : { kind: 'magnet' as const, uri: source },
        outputDir,
        ...(request.paused !== undefined && { paused: request.paused }),
        ...(request.seed !== undefined && { seed: request.seed }),
        ...(size !== undefined && { size }),
      }),
      ...(outputPath !== undefined && { outputPath }),
    };
    this.library = addEntry(this.library, entry);
    await this.save();
    this.options.log.write('info', `Added ${printable(name) || infoHash}, saving into ${outputDir}`, infoHash.slice(0, 8));
    if (entry.desired === 'running') {
      this.startRun(entry);
    }
    this.changed('added', infoHash);
    return { summary: this.summary(infoHash), existed: false };
  }

  /** Stops a torrent and keeps it paused, also after a restart. Its partial download is kept. */
  async pause(infoHash: string): Promise<TorrentSummary> {
    this.entry(infoHash);
    this.library = setDesired(this.library, infoHash, 'paused');
    await this.save();
    await this.stopRun(infoHash);
    this.options.log.write('info', 'Paused', infoHash.slice(0, 8));
    this.changed();
    return this.summary(infoHash);
  }

  /**
   * Starts a paused or failed torrent again. A complete one stays as it is,
   * unless it seeds. One whose finished files are gone is downloaded again.
   */
  async resume(infoHash: string): Promise<TorrentSummary> {
    const { missingFiles } = this.entry(infoHash);
    this.library = updateEntry(setDesired(this.library, infoHash, 'running'), infoHash, ({ lastError: _, ...rest }) =>
      missingFiles ? startOver(rest) : rest,
    );
    this.failures.delete(infoHash);
    if (missingFiles) await this.forgetPieces(infoHash);
    await this.save();
    const run = this.runs.get(infoHash);
    if (run?.retryTimer) {
      clearTimeout(run.retryTimer);
      this.runs.delete(infoHash);
    } else if (run?.checkOnly) {
      await this.stopRun(infoHash); // checking a paused torrent: download now instead
    }
    const entry = this.entry(infoHash);
    if (shouldRun(entry) && !this.options.offline) {
      this.startRun(entry);
      this.options.log.write('info', missingFiles ? 'Downloading it all again, since its files were missing' : 'Resumed', infoHash.slice(0, 8));
    }
    this.changed();
    return this.summary(infoHash);
  }

  /**
   * Checks a torrent's files again, in the background. One that runs, or
   * should, starts again with the check, then downloads what's missing and
   * goes on as before; a paused one is only checked, and stays paused.
   */
  async recheck(infoHash: string): Promise<TorrentSummary> {
    const entry = this.entry(infoHash);
    const label = printable(entry.name) || infoHash;
    if (entry.missingFiles) {
      throw new ControlError('invalid', `The files of ${label} are missing; resume it to download them again`);
    }
    if (entry.outputPath === undefined || !(await this.metadataOf(entry))) {
      throw new ControlError('invalid', `${label} has nothing to check yet: its metadata hasn't arrived`);
    }
    if (this.options.offline) {
      throw new ControlError('invalid', 'Only the daemon checks files'); // commands start it first
    }
    const tag = infoHash.slice(0, 8);
    const restart = async (): Promise<void> => {
      await this.stopRun(infoHash);
      const current = this.library.torrents.find((t) => t.infoHash === infoHash);
      if (!current) return; // removed meanwhile
      if (current.desired === 'running') {
        this.startRun(current, { recheck: true });
      } else {
        this.startCheck(current);
      }
      this.changed();
    };
    this.options.log.write('info', 'Checking the files again', tag);
    const run = this.runs.get(infoHash);
    if (run && run.retryTimer === undefined && run.session.isActive) {
      // Stopping a running torrent takes a moment (trackers hear about it), so don't wait for it.
      void restart().catch((err: unknown) => this.options.log.write('warning', `Could not check the files: ${errorMessage(err)}`, tag));
    } else {
      await restart();
    }
    return this.summary(infoHash);
  }

  /** What `remove` with `deleteFiles` would delete. */
  async filesOf(infoHash: string): Promise<{ files: number; bytes: number; outputPath?: string }> {
    const entry = this.entry(infoHash);
    const metadata = await this.metadataOf(entry);
    if (!metadata || entry.outputPath === undefined) return { files: 0, bytes: 0 };
    const found = await findTorrentFiles(entry.outputPath, metadata);
    return { files: found.files.length, bytes: found.bytes, outputPath: entry.outputPath };
  }

  private async metadataOf(entry: LibraryEntry): Promise<TorrentMetadata | undefined> {
    const cached = this.metadataCache.get(entry.infoHash);
    if (cached) return cached;
    const file = await this.options.store.readTorrentFile(entry.infoHash);
    try {
      const metadata = file && parseTorrent(file);
      if (metadata) this.metadataCache.set(entry.infoHash, metadata);
      return metadata;
    } catch {
      return undefined;
    }
  }

  /** Stops a torrent and forgets it. Its files stay, unless `deleteFiles`. */
  async remove(infoHash: string, deleteFiles: boolean): Promise<RemoveResult> {
    const entry = this.entry(infoHash);
    await this.stopRun(infoHash);
    const metadata = deleteFiles ? await this.metadataOf(entry) : undefined;
    this.library = removeEntry(this.library, infoHash);
    await this.save();
    this.failures.delete(infoHash);
    await this.options.store.removeTorrentFile(infoHash);
    await this.forgetPieces(infoHash);
    this.metadataCache.delete(infoHash);
    let result: RemoveResult = {};
    if (deleteFiles) {
      const found = metadata && entry.outputPath !== undefined ? await findTorrentFiles(entry.outputPath, metadata) : undefined;
      if (found) await deleteTorrentFiles(found);
      result = { deleted: { files: found?.files.length ?? 0, bytes: found?.bytes ?? 0 } };
    }
    this.options.log.write('info', `Removed ${printable(entry.name) || infoHash}${deleteFiles ? ', and deleted its files' : ''}`, infoHash.slice(0, 8));
    this.changed('removed', infoHash);
    return result;
  }

  /** Stops every torrent, keeping partial downloads, and saves the library. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.saveTimer);
    await Promise.all([...this.runs.keys()].map((hash) => this.stopRun(hash)));
    await this.save();
  }

  /** Waits until everything changed so far is saved. */
  flush(): Promise<void> {
    return this.save();
  }

  /** Listens to what happens, for subscribers. Returns a function that stops listening. */
  on(listener: (event: ManagerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(type: ManagerEvent['type'] = 'changed', infoHash?: string): void {
    const event: ManagerEvent = { type, ...(infoHash !== undefined && { infoHash }) };
    this.listeners.forEach((listener) => listener(event));
  }

  /**
   * Everything known about one torrent. A running one adds its peers,
   * trackers, files and pieces, worked out now: ask only for a torrent being shown.
   */
  async detail(infoHash: string): Promise<TorrentDetail> {
    const summary = this.summary(infoHash);
    const entry = this.entry(infoHash);
    const metadata = await this.metadataOf(entry);
    const run = this.runs.get(infoHash);
    const live = run?.retryTimer === undefined ? run?.session.detail() : undefined;
    // Also while a run hasn't got as far as its pieces yet (starting, checking).
    const stored = live?.pieces === undefined && metadata ? await this.storedPieces(entry, metadata) : undefined;
    return {
      ...summary,
      ...(entry.source.kind === 'magnet' && { magnet: entry.source.uri }),
      private: metadata?.isPrivate === true,
      ...(summary.size !== undefined && summary.size > 0 && { ratio: summary.uploadedBytes / summary.size }),
      ...(metadata && {
        pieceLength: metadata.pieceLength,
        pieceCount: metadata.pieceHashes.length,
        ...(metadata.comment !== undefined && { comment: metadata.comment }),
        ...(metadata.createdBy !== undefined && { createdBy: metadata.createdBy }),
        files: stored?.files ?? metadata.files.filter((f) => !f.padding).map((f) => ({ path: f.path.join('/'), size: f.length })),
        trackers: [...new Set([...(metadata.announce !== undefined ? [metadata.announce] : []), ...(metadata.announceList ?? []).flat()])],
      }),
      ...(stored && { pieces: stored.pieces }),
      ...live,
    };
  }

  /**
   * The pieces and file progress of a torrent that isn't running (or not
   * yet), without reading its files: all of them once complete, none if its
   * files are gone, otherwise the bitfield saved when it last stopped.
   */
  private async storedPieces(entry: LibraryEntry, metadata: TorrentMetadata): Promise<{ pieces: PiecesDetail; files: FileDetail[] } | undefined> {
    const count = metadata.pieceHashes.length;
    let bits: Bitfield | undefined;
    if (entry.missingFiles) {
      bits = Bitfield.createEmpty(count);
    } else if (isComplete(entry)) {
      bits = Bitfield.createEmpty(count);
      for (let i = 0; i < count; i += 1) bits.setPiece(i);
    } else {
      const saved = await this.savedBitfield(entry.infoHash);
      try {
        bits = saved ? Bitfield.fromPayload(saved, count) : undefined;
      } catch {
        bits = undefined; // from another version of the torrent, or damaged: just don't show it
      }
    }
    if (!bits) return undefined;
    const have = bits;
    let done = 0;
    for (let i = 0; i < count; i += 1) if (have.hasPiece(i)) done += 1;
    const progress = new FileProgress(new FileLayout(metadata.files), metadata.pieceLength, (i) => have.hasPiece(i));
    const files = metadata.files.flatMap((file, i) => {
      if (file.padding) return [];
      const doneBytes = progress.doneBytes(i);
      return [{ path: file.path.join('/'), size: file.length, doneBytes, percent: file.length > 0 ? (doneBytes / file.length) * 100 : 100 }];
    });
    return { pieces: { done, missing: count - done, inProgress: [], bitfield: have.buffer.toString('hex') }, files };
  }

  private async savedBitfield(infoHash: string): Promise<Buffer | undefined> {
    let saved = this.bitfieldCache.get(infoHash);
    if (saved === undefined) {
      saved = (await this.options.store.readBitfield(infoHash).catch(() => undefined)) ?? null;
      this.bitfieldCache.set(infoHash, saved);
    }
    return saved ?? undefined;
  }

  /** Saves the pieces a run ended with. */
  private async savePieces(infoHash: string, session: TorrentSession): Promise<void> {
    let pieces: PiecesDetail | undefined;
    try {
      pieces = session.pieces();
    } catch {
      return;
    }
    if (pieces) await this.storePieces(infoHash, Buffer.from(pieces.bitfield, 'hex'));
  }

  /** Saves which pieces a torrent has, for showing it while it doesn't run. */
  private async storePieces(infoHash: string, bits: Buffer): Promise<void> {
    this.bitfieldCache.set(infoHash, bits);
    await this.options.store.saveBitfield(infoHash, bits).catch((err: unknown) => {
      this.options.log.write('warning', `Could not save which pieces it has: ${errorMessage(err)}`, infoHash.slice(0, 8));
    });
  }

  private async forgetPieces(infoHash: string): Promise<void> {
    this.bitfieldCache.delete(infoHash);
    await this.options.store.removeBitfield(infoHash).catch(() => undefined);
  }

  /** At start: a finished torrent that doesn't run is marked if its files have gone, so that `list` says so. */
  private async noticeMissing(entry: LibraryEntry): Promise<void> {
    if (entry.outputPath === undefined) return;
    const there = await fs.lstat(entry.outputPath).then(
      () => true,
      (err: unknown) => (err as { code?: unknown }).code !== 'ENOENT',
    );
    if (!there && !this.runs.has(entry.infoHash)) await this.markMissing(entry.infoHash, entry.outputPath);
  }

  /** A finished torrent's files are gone. It waits for the user to resume it; nothing is recreated until then. */
  private async markMissing(infoHash: string, outputPath: string): Promise<void> {
    this.library = updateEntry(this.library, infoHash, (e) => ({
      ...withoutCompletedFiles(e),
      missingFiles: true,
      doneBytes: 0,
      lastError: { message: MISSING_FILES, at: new Date().toISOString() },
    }));
    await this.forgetPieces(infoHash);
    this.options.log.write('warning', `${new MissingOutputError(outputPath).message}. Nothing was recreated`, infoHash.slice(0, 8));
    await this.save();
    this.changed();
  }

  /** Saves each finished file's size and time, so that the next start can trust them without a check. */
  private async recordCompleted(infoHash: string, torrent: TorrentMetadata | undefined, outputPath: string): Promise<void> {
    if (!torrent) return;
    const files = await recordFiles(outputFiles(outputPath, torrent)).catch(() => undefined);
    if (!files) return;
    this.library = updateEntry(this.library, infoHash, (e) => ({ ...e, completedFiles: files }));
    await this.save();
  }

  private save(): Promise<void> {
    this.dirty = true;
    this.saveChain = this.saveChain
      .then(async () => {
        if (!this.dirty) return;
        this.dirty = false;
        await this.options.store.save(this.library);
      })
      .catch((err: unknown) => {
        this.options.log.write('warning', `Could not save the library: ${errorMessage(err)}`);
      });
    return this.saveChain;
  }

  private async stopRun(infoHash: string): Promise<void> {
    const run = this.runs.get(infoHash);
    if (!run) return;
    clearTimeout(run.retryTimer);
    if (run.retryTimer !== undefined) {
      this.runs.delete(infoHash);
      return;
    }
    run.session.controller.abort();
    await run.done;
  }

  /** A port for a new run: the first one not used by another. */
  private portOffset(): number {
    const used = new Set([...this.runs.values()].map((r) => r.portOffset));
    let offset = 0;
    while (used.has(offset)) offset += 1;
    return offset;
  }

  private flushTotals(infoHash: string, run: Run): void {
    const now = Date.now();
    if (run.session.isActive) {
      run.pending.activeSeconds += (now - run.lastTick) / 1000;
    }
    run.lastTick = now;
    const { downloadedBytes, uploadedBytes } = run.pending;
    const activeSeconds = Math.floor(run.pending.activeSeconds);
    if (downloadedBytes === 0 && uploadedBytes === 0 && activeSeconds === 0) return;
    this.library = recordTotals(this.library, infoHash, { downloadedBytes, uploadedBytes, activeSeconds });
    run.pending = { downloadedBytes: 0, uploadedBytes: 0, activeSeconds: run.pending.activeSeconds - activeSeconds };
    this.dirty = true;
  }

  private newRun(entry: LibraryEntry, options: Pick<Run, 'recheck' | 'checkOnly'>): Run | undefined {
    if (this.stopping || this.options.offline || this.runs.has(entry.infoHash)) return undefined;
    const source = entry.source.kind === 'magnet' ? entry.source.uri : this.options.store.torrentFile(entry.infoHash);
    const session = new TorrentSession(source);
    session.name = printable(entry.name) || session.name;
    const run: Run = {
      session,
      pending: { downloadedBytes: 0, uploadedBytes: 0, activeSeconds: 0 },
      done: Promise.resolve(),
      portOffset: options.checkOnly ? -1 : this.portOffset(),
      lastTick: Date.now(),
      ...options,
    };
    this.runs.set(entry.infoHash, run);
    return run;
  }

  private startRun(entry: LibraryEntry, options: { recheck?: boolean } = {}): void {
    const run = this.newRun(entry, options);
    if (run) run.done = this.execute(entry.infoHash, run);
  }

  /** Checks a paused torrent's files in the background, and saves what it has. */
  private startCheck(entry: LibraryEntry): void {
    const run = this.newRun(entry, { checkOnly: true });
    if (run) run.done = this.checkOnly(entry.infoHash, run);
  }

  private async checkOnly(infoHash: string, run: Run): Promise<void> {
    const { session } = run;
    const { log } = this.options;
    const tag = infoHash.slice(0, 8);
    const entry = this.entry(infoHash);
    const { outputPath } = entry;
    const metadata = await this.metadataOf(entry);
    const inPlace = entry.completedAt !== undefined;
    try {
      if (!metadata || outputPath === undefined) return;
      const part = await fs.lstat(outputPath + PART_SUFFIX).catch(() => undefined);
      if (!inPlace && !part) {
        log.write('info', 'Nothing downloaded yet, so there is nothing to check', tag);
        return;
      }
      const output = await openOutput(metadata, {
        outputPath,
        keepPartial: true,
        signal: session.controller.signal,
        checkRate: this.checkLimiter,
        onCheck: (progress) => session.handle({ type: 'checking', progress }),
        ...(inPlace && { inPlace: { recheck: true } }),
      });
      session.status = 'stopped';
      await output.writer.abort(); // closes the files; a `.part` is kept, finished files are never touched
      const bits = Bitfield.createEmpty(metadata.pieceHashes.length);
      output.completed.forEach((i) => bits.setPiece(i));
      await this.storePieces(infoHash, bits.buffer);
      const complete = output.completedBytes === metadata.length;
      this.library = updateEntry(this.library, infoHash, (e) => ({
        ...(inPlace && !complete ? withoutCompletedFiles(e) : e),
        doneBytes: output.completedBytes,
      }));
      const good = `${output.completed.size} of ${metadata.pieceHashes.length} pieces`;
      if (inPlace && !complete) {
        const names = nameSome((output.damagedFiles ?? []).map((p) => p || metadata.name));
        log.write('warning', `Checked the files: ${good} are good. Pieces are missing or damaged in ${names}; resume it to download them again`, tag);
      } else {
        log.write('info', `Checked the files: ${inPlace ? `all ${metadata.pieceHashes.length} pieces are good` : `${good} downloaded`}`, tag);
      }
    } catch (err) {
      if (err instanceof MissingOutputError) {
        await this.markMissing(infoHash, err.outputPath);
      } else if (!session.controller.signal.aborted) {
        log.write('warning', `Could not check the files: ${errorMessage(err)}`, tag);
      }
    } finally {
      session.status = 'stopped';
      if (this.runs.get(infoHash) === run) this.runs.delete(infoHash);
      await this.save();
      this.changed();
    }
  }

  /** Tries a failed torrent again later, waiting longer after each failure in a row. */
  private scheduleRetry(infoHash: string, run: Run): void {
    const n = this.failures.get(infoHash) ?? 0;
    this.failures.set(infoHash, n + 1);
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    const delay = delays[Math.min(n, delays.length - 1)] ?? 60_000;
    const tag = infoHash.slice(0, 8);
    run.retryAt = Date.now() + delay;
    run.retryTimer = setTimeout(() => {
      if (this.runs.get(infoHash) !== run) return;
      this.runs.delete(infoHash);
      const current = this.library.torrents.find((t) => t.infoHash === infoHash);
      if (current?.desired === 'running') {
        this.options.log.write('info', 'Trying again', tag);
        this.startRun(current);
        this.changed();
      }
    }, delay);
    this.options.log.write('info', `Trying again in ${Math.round(delay / 1000)} s`, tag);
  }

  private async execute(infoHash: string, run: Run): Promise<void> {
    const { session } = run;
    const { settings, log, store } = this.options;
    const tag = infoHash.slice(0, 8);
    const peerFailures = new PeerFailureSummary((message) => log.write('info', message, tag));
    let lastUploaded = 0;
    let lastDownloaded: number | undefined;
    const entry = this.entry(infoHash);
    const magnetUri = entry.source.kind === 'magnet' ? entry.source.uri : undefined;
    /** The download finished in an earlier run: its files are where they belong, not in a `.part`. */
    const inPlace = entry.completedAt !== undefined;
    const onEvent = (event: ClientEvent): void => {
      if (event.type === 'metadata') {
        const other = this.clash(event.outputPath, infoHash);
        if (other) {
          throw new Error(`"${printable(other.name)}" in the library is saved to ${printable(event.outputPath)} too. Remove this one and add it again with -o <directory>`);
        }
        this.library = updateEntry(this.library, infoHash, (e) => ({ ...e, name: event.torrent.name, size: event.torrent.length, outputPath: event.outputPath }));
        if (event.rawInfo && magnetUri !== undefined) {
          const trackers = (() => {
            try {
              return parseMagnetLink(magnetUri).trackers;
            } catch {
              return [];
            }
          })();
          void store.saveTorrentFile(infoHash, torrentFileFor(event.rawInfo, trackers)).catch(() => undefined);
        }
        void this.save();
      }
      session.handle(event);
      switch (event.type) {
        case 'progress': {
          const p = event.progress;
          if (lastDownloaded !== undefined && p.downloadedBytes > lastDownloaded) {
            run.pending.downloadedBytes += p.downloadedBytes - lastDownloaded;
          }
          lastDownloaded = p.downloadedBytes;
          run.pending.uploadedBytes += Math.max(0, p.uploadedBytes - lastUploaded);
          lastUploaded = p.uploadedBytes;
          this.library = updateEntry(this.library, infoHash, (e) => ({ ...e, doneBytes: p.downloadedBytes }));
          break;
        }
        case 'checking': {
          const { validPieces, totalPieces } = event.progress;
          if (event.progress.checkedPieces < totalPieces) break;
          if (!inPlace) {
            log.write('info', `Resuming: ${validPieces} of ${totalPieces} pieces already downloaded`, tag);
          } else if (validPieces === totalPieces) {
            log.write('info', `Checked the files: all ${totalPieces} pieces are good`, tag);
          } else {
            // Not to be trusted on the next start, even if the sizes and times stay the same.
            this.library = updateEntry(this.library, infoHash, withoutCompletedFiles);
            log.write('info', `Checked the files: ${validPieces} of ${totalPieces} pieces are good`, tag);
            void this.save();
          }
          break;
        }
        case 'complete': {
          this.library = updateEntry(this.library, infoHash, ({ lastError: _, ...e }) => ({
            ...e,
            completedAt: e.completedAt ?? new Date().toISOString(),
            doneBytes: event.result.totalBytes,
          }));
          const seeding = session.status === 'seeding' && entry.options.seed;
          const where = event.result.outputPath;
          if (inPlace && event.result.resumedBytes === event.result.totalBytes) {
            log.write('info', seeding ? `Seeding ${where}` : `Complete: ${where}`, tag);
          } else {
            log.write('info', `Done: saved to ${where}${seeding ? '; seeding' : ''}`, tag);
          }
          run.recording = this.recordCompleted(infoHash, session.torrent, where);
          void this.save();
          this.changed();
          break;
        }
        case 'kept':
          log.write('info', `Partial download kept in ${event.path}`, tag);
          break;
        case 'log':
          if (event.level === 'peer-failure') {
            peerFailures.add();
            log.write('peer-failure', event.message, tag);
          } else {
            log.write(event.level, event.message, tag);
          }
          break;
      }
    };
    const start = magnetUri !== undefined && !(await store.readTorrentFile(infoHash)) ? 'magnet' : 'file';
    let retry = false;
    try {
      if (!inPlace) await fs.mkdir(entry.outputDir, { recursive: true }); // finished files that are gone stay gone
      const port = settings.port === 0 || settings.port + run.portOffset > 65535 ? 0 : settings.port + run.portOffset;
      const clientOptions: ClientOptions = {
        out: entry.outputDir + path.sep,
        cwd: entry.outputDir,
        port,
        listen: true,
        udp: settings.udp,
        mapPort: settings.mapPort,
        keepPartial: true,
        seed: entry.options.seed,
        ...(this.limiter !== undefined && { uploadLimit: this.limiter }),
        dht: settings.dht && (settings.dhtBootstrap ? { bootstrap: settings.dhtBootstrap } : true),
        signal: session.controller.signal,
        checkRate: this.checkLimiter,
        ...(inPlace && { inPlace: { recheck: run.recheck === true, ...(entry.completedFiles && { recorded: entry.completedFiles }) } }),
        ...(settings.peerTimeout !== undefined && { peerTimeoutMs: settings.peerTimeout * 1000 }),
        ...this.options.clientOptions,
        onEvent,
      };
      log.write('info', `Starting${start === 'magnet' ? ' (fetching the metadata from peers)' : inPlace ? ` from the finished files` : ''}`, tag);
      const result =
        start === 'magnet'
          ? await downloadFromMagnetLink(magnetUri as string, clientOptions)
          : await downloadFromTorrentFile(store.torrentFile(infoHash), clientOptions);
      session.succeeded(result);
      this.failures.delete(infoHash);
    } catch (err) {
      session.failed(err);
      if (err instanceof MissingOutputError && session.status === 'failed') {
        await this.markMissing(infoHash, err.outputPath);
      } else if (session.status === 'failed') {
        const message = session.error ?? 'failed';
        this.library = updateEntry(this.library, infoHash, (e) => ({ ...e, lastError: { message, at: new Date().toISOString() } }));
        const current = this.library.torrents.find((t) => t.infoHash === infoHash);
        retry = !this.stopping && current?.desired === 'running' && !PERMANENT_ERROR.test(message);
        log.write('warning', `Failed: ${message}${retry ? '' : ' (not retrying; fix it, then resume)'}`, tag);
        if (retry) this.scheduleRetry(infoHash, run);
      }
    } finally {
      peerFailures.flush();
      this.flushTotals(infoHash, run);
      await run.recording;
      await this.savePieces(infoHash, session);
      await this.save();
    }
    if (!retry && this.runs.get(infoHash) === run) {
      this.runs.delete(infoHash);
    }
    this.changed();
  }
}
