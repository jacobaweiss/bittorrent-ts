import * as fs from 'fs/promises';
import * as path from 'path';
import { encode } from './bencode';
import { ClientEvent, ClientOptions, downloadFromMagnetLink, downloadFromTorrentFile, resolveOutputPath } from './client';
import { ControlError } from './control';
import { DaemonLog } from './daemon-log';
import { validateFilePaths } from './file-layout';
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
import { deleteTorrentFiles, findTorrentFiles } from './remove-files';
import { TorrentSession } from './session';
import { RunState, summarize, TorrentDetail, TorrentSummary } from './summary';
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

  constructor(private readonly options: ManagerOptions) {
    this.library = options.library;
    const limit = options.settings.uploadLimit;
    this.limiter = limit === undefined || limit === 0 ? limit : new RateLimiter(limit * 1024);
  }

  get settings(): DaemonSettings {
    return this.options.settings;
  }

  /** Starts every torrent the user wants running. */
  start(): void {
    if (this.options.offline) return;
    for (const entry of this.library.torrents) {
      if (entry.desired === 'running' && entry.completedAt === undefined) {
        this.startRun(entry);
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

  /** Starts a paused or failed torrent again. A complete one stays as it is. */
  async resume(infoHash: string): Promise<TorrentSummary> {
    const entry = this.entry(infoHash);
    this.library = updateEntry(setDesired(this.library, infoHash, 'running'), infoHash, ({ lastError: _, ...rest }) => rest);
    this.failures.delete(infoHash);
    await this.save();
    const run = this.runs.get(infoHash);
    if (run?.retryTimer) {
      clearTimeout(run.retryTimer);
      this.runs.delete(infoHash);
    }
    if (entry.completedAt === undefined && !this.options.offline) {
      this.startRun(this.entry(infoHash));
      this.options.log.write('info', 'Resumed', infoHash.slice(0, 8));
    }
    this.changed();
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
    const done = entry.completedAt !== undefined;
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
        files: metadata.files
          .filter((f) => !f.padding)
          .map((f) => ({ path: f.path.join('/'), size: f.length, ...(done && { doneBytes: f.length, percent: 100 }) })),
        trackers: [...new Set([...(metadata.announce !== undefined ? [metadata.announce] : []), ...(metadata.announceList ?? []).flat()])],
      }),
      ...live,
    };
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

  private startRun(entry: LibraryEntry): void {
    if (this.stopping || this.options.offline || this.runs.has(entry.infoHash)) return;
    const source = entry.source.kind === 'magnet' ? entry.source.uri : this.options.store.torrentFile(entry.infoHash);
    const session = new TorrentSession(source);
    session.name = printable(entry.name) || session.name;
    const run: Run = {
      session,
      pending: { downloadedBytes: 0, uploadedBytes: 0, activeSeconds: 0 },
      done: Promise.resolve(),
      portOffset: this.portOffset(),
      lastTick: Date.now(),
    };
    this.runs.set(entry.infoHash, run);
    run.done = this.execute(entry.infoHash, run);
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
        case 'checking':
          if (event.progress.checkedPieces === event.progress.totalPieces) {
            log.write('info', `Resuming: ${event.progress.validPieces} of ${event.progress.totalPieces} pieces already downloaded`, tag);
          }
          break;
        case 'complete':
          this.library = updateEntry(this.library, infoHash, ({ lastError: _, ...e }) => ({
            ...e,
            completedAt: e.completedAt ?? new Date().toISOString(),
            doneBytes: event.result.totalBytes,
          }));
          log.write('info', `Done: saved to ${event.result.outputPath}${session.status === 'seeding' && entry.options.seed ? '; seeding' : ''}`, tag);
          void this.save();
          this.changed();
          break;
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
      await fs.mkdir(entry.outputDir, { recursive: true });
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
        ...(settings.peerTimeout !== undefined && { peerTimeoutMs: settings.peerTimeout * 1000 }),
        ...this.options.clientOptions,
        onEvent,
      };
      log.write('info', `Starting${start === 'magnet' ? ' (fetching the metadata from peers)' : ''}`, tag);
      const result =
        start === 'magnet'
          ? await downloadFromMagnetLink(magnetUri as string, clientOptions)
          : await downloadFromTorrentFile(store.torrentFile(infoHash), clientOptions);
      session.succeeded(result);
      this.failures.delete(infoHash);
    } catch (err) {
      session.failed(err);
      if (session.status === 'failed') {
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
      await this.save();
    }
    if (!retry && this.runs.get(infoHash) === run) {
      this.runs.delete(infoHash);
    }
    this.changed();
  }
}
