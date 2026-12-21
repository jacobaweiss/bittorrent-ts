import * as fs from 'fs/promises';
import * as path from 'path';
import { Announcer } from './announcer';
import { DEFAULT_DHT_BOOTSTRAP, DhtPeerFinder } from './dht';
import {
  CheckProgress,
  DEFAULT_LOW_PEER_THRESHOLD,
  DownloadOutput,
  DownloadProgress,
  DownloadResult,
  DEFAULT_PEER_TIMEOUT_MS,
  DownloadSnapshot,
  downloadTorrent,
  InPlaceOptions,
  openOutput,
  PeersExhaustedError,
} from './downloader';
import { validateFilePaths } from './file-layout';
import { Log, LogLevel } from './log';
import { MagnetLink, parseMagnetLink } from './magnet';
import { fetchMetadata } from './metadata';
import { nameSome } from './output-files';
import { PeerListener } from './peer-listener';
import { PeerPool, PeerPoolOptions, PeerSource } from './peer-pool';
import { PART_SUFFIX } from './piece-writer';
import { PortMapper, PortMapperOptions } from './port-mapper';
import { parseInfo, parseTorrentFile, TorrentMetadata } from './torrent';
import { DEFAULT_PORT, generatePeerId, isLoopbackIp, PeerAddress } from './tracker';
import { RateLimiter } from './uploader';
import { describeFileError, errorMessage } from './errors';
import type { LiveDetail } from './summary';

/** Download progress, plus what the client knows. */
export interface ClientProgress extends DownloadProgress {
  uploadedBytes: number;
  /** The download is complete, and we only upload now. */
  seeding?: true;
  /** While no peer is connected: when the next tracker announce is due. */
  nextAnnounceInMs?: number;
}

export type ClientEvent =
  /** The torrent's metadata has to be fetched from peers first; `metadata` follows. */
  | { type: 'magnet'; magnet: MagnetLink }
  /** `rawInfo` (the info dictionary's exact bytes) is given for a magnet link, whose metadata came from peers. */
  | { type: 'metadata'; torrent: TorrentMetadata; outputPath: string; rawInfo?: Buffer }
  /** An earlier run's partial download is being checked; the last one has `checkedPieces === totalPieces`. */
  | { type: 'checking'; progress: CheckProgress }
  | { type: 'peers'; count: number }
  /** The download is complete and in place. With `seed`, seeding starts now. */
  | { type: 'complete'; result: ClientResult }
  /** The download did not finish, but what there is of it was kept at `path` to be resumed. */
  | { type: 'kept'; path: string }
  | { type: 'progress'; progress: ClientProgress }
  | { type: 'log'; level: LogLevel; message: string }
  /**
   * Sent once, as soon as the torrent runs: `snapshot()` describes its peers,
   * trackers, files and pieces when called, for a show view. It's pulled, not
   * pushed, so nothing is worked out while nobody looks, and calls closer
   * together than `SNAPSHOT_MAX_AGE_MS` get the same answer, unless `fresh`.
   */
  | { type: 'snapshot'; snapshot: (fresh?: boolean) => LiveDetail };

/**
 * Reported as `left` until a magnet link's metadata says how large the
 * torrent is. It must not be 0, which would tell trackers we're a seed.
 */
const UNKNOWN_LEFT = 16384;
/** How often progress is re-emitted while nothing else changes (e.g. waiting for peers). */
const PROGRESS_TICK_MS = 1000;
/** A snapshot younger than this is given again rather than worked out anew. */
export const SNAPSHOT_MAX_AGE_MS = 900;

export interface ClientOptions {
  /**
   * Output file, or an existing directory to place `torrent.name` in. Default:
   * `./<torrent.name>`. For a multi-file torrent, `torrent.name` is the root
   * directory the files are saved under.
   */
  out?: string;
  /**
   * Port reported to the tracker. Default 6881. With `listen`, the port to
   * listen on: if it's taken, one of the next 10 is used, and 0 lets the OS choose.
   */
  port?: number;
  /** Accept connections from peers. Default `false`. */
  listen?: boolean | { host?: string };
  /**
   * With `listen`, ask the router to forward the port (PCP, NAT-PMP, or UPnP),
   * so that peers outside the local network can connect. These use UDP, so
   * `udp: false` turns them off too. Default `false`.
   */
  mapPort?: boolean | Omit<PortMapperOptions, 'port' | 'log' | 'onMapped'>;
  /**
   * Also find peers through the DHT (never for a private torrent). Default
   * `false`. `bootstrap` lists `host:port` of nodes to start from.
   */
  dht?: boolean | { bootstrap?: readonly string[] };
  /**
   * `false` sends no UDP traffic at all: no DHT, no `udp://` trackers, and no `mapPort`.
   * Default `true`.
   */
  udp?: boolean;
  /**
   * Keep the partial download when interrupted or on failure, so that the next
   * run continues it. Default `true`.
   */
  keepPartial?: boolean;
  /**
   * Most bytes per second to upload, for all peers together, or a limiter
   * shared with other torrents. 0 turns uploading off. Default: no limit.
   */
  uploadLimit?: number | RateLimiter;
  /**
   * Once everything is downloaded, go on uploading until `signal` aborts, and
   * then resolve. Default `false`.
   */
  seed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: ClientEvent) => void;
  trackerTimeoutMs?: number;
  /** Retries for the first tracker announce (tracker defaults when omitted). */
  trackerRetryDelaysMs?: readonly number[];
  /** Never announce more often than this. Default 30 s. */
  minAnnounceGapMs?: number;
  /** Retry delay for a tracker that fails mid-download (doubles each time). Default 30 s. */
  trackerFailureBackoffMs?: number;
  /** Fail after this long with no connected peer. Default 5 minutes. */
  peerTimeoutMs?: number;
  /** Reconnect backoff for peers that disconnect. */
  reconnect?: Omit<PeerPoolOptions, 'now' | 'accept'>;
  maxConnections?: number;
  /** Working directory used to resolve relative paths. Default `process.cwd()`. */
  cwd?: string;
  /**
   * The output is this torrent's finished download from an earlier run: open
   * it where it is, checking it unless it's unchanged, and download only
   * what's missing (Story 44). Without it, an earlier run's `.part` is resumed.
   */
  inPlace?: InPlaceOptions;
  /** Read at most this many bytes per second while checking files, or share a limiter. Default: no limit. */
  checkRate?: number | RateLimiter;
}

export interface ClientResult extends DownloadResult {
  name: string;
  /** `outputPath` is a directory holding the torrent's files. */
  isMultiFile: boolean;
  /** Time until the download was complete, without seeding. */
  elapsedMs: number;
  uploadedBytes: number;
}

/**
 * Reduces a torrent's `name` to a safe single file name. The name comes from
 * an untrusted file, so separators and `..` must never escape the target
 * directory (e.g. `../../.bashrc`).
 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).filter((part) => part !== '').pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f]/g, '');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    throw new Error(`Torrent name ${JSON.stringify(name)} is not a usable file name`);
  }
  return cleaned;
}

/**
 * Resolves where to save the download: `out` itself, or `out/<name>` when
 * `out` is an existing directory (or ends with a path separator).
 *
 * A multi-file torrent always saves into a `<name>` directory: `./<name>` by
 * default, or `<out>/<name>`.
 */
export async function resolveOutputPath(
  torrentName: string,
  out: string | undefined,
  cwd: string,
  options: { multiFile?: boolean } = {},
): Promise<string> {
  const fileName = safeFileName(torrentName);
  if (out === undefined) {
    return path.resolve(cwd, fileName);
  }
  const target = path.resolve(cwd, out);
  if (options.multiFile) {
    return path.join(target, fileName);
  }
  if (/[\\/]$/.test(out)) {
    return path.join(target, fileName);
  }
  const stat = await fs.stat(target).catch(() => undefined);
  return stat?.isDirectory() ? path.join(target, fileName) : target;
}

/** Downloads the torrent described by a `.torrent` file. */
export async function downloadFromTorrentFile(
  torrentPath: string,
  options: ClientOptions = {},
): Promise<ClientResult> {
  let torrent: TorrentMetadata;
  try {
    torrent = await parseTorrentFile(path.resolve(options.cwd ?? process.cwd(), torrentPath));
    if (torrent.isMultiFile) {
      validateFilePaths(torrent.files);
    }
  } catch (err) {
    throw new Error(`Could not load torrent file "${torrentPath}": ${describeFileError(err)}`);
  }
  return download({ ...torrent, peers: [], torrent }, options);
}

/** Downloads the torrent a `magnet:` link names, getting its metadata from peers. */
export async function downloadFromMagnetLink(link: string, options: ClientOptions = {}): Promise<ClientResult> {
  const magnet = parseMagnetLink(link);
  options.onEvent?.({ type: 'magnet', magnet });
  return download({ infoHash: magnet.infoHash, announceList: [magnet.trackers], peers: magnet.peers }, options);
}

/** What is known about a torrent before contacting anyone. */
interface DownloadSource extends Pick<TorrentMetadata, 'infoHash' | 'announce' | 'announceList' | 'nodes'> {
  /** Peers to try straight away. */
  peers: PeerAddress[];
  /** Missing for a magnet link: fetched from peers. */
  torrent?: TorrentMetadata;
}

/**
 * Listen for peers -> announce to trackers and search the DHT -> for a magnet
 * link, fetch the metadata -> download from peers -> verified file(s) on disk.
 */
async function download(source: DownloadSource, options: ClientOptions): Promise<ClientResult> {
  const started = Date.now();
  const cwd = options.cwd ?? process.cwd();
  const emit = options.onEvent ?? (() => undefined);
  const { infoHash } = source;
  let { torrent } = source;
  const keepPartial = options.keepPartial ?? true;
  let output: DownloadOutput | undefined;
  let verifiedBytes = 0;
  const chooseOutput = async (metadata: TorrentMetadata, rawInfo?: Buffer): Promise<string> => {
    const chosen = await resolveOutputPath(metadata.name, options.out, cwd, { multiFile: metadata.isMultiFile });
    emit({ type: 'metadata', torrent: metadata, outputPath: chosen, ...(rawInfo !== undefined && { rawInfo }) });
    let checking = false;
    try {
      output = await openOutput(metadata, {
        outputPath: chosen,
        keepPartial,
        onCheck: (progress) => {
          checking = true;
          emit({ type: 'checking', progress });
        },
        ...(options.signal !== undefined && { signal: options.signal }),
        ...(options.checkRate !== undefined && { checkRate: options.checkRate }),
        ...(options.inPlace !== undefined && { inPlace: options.inPlace }),
      });
    } catch (err) {
      if (checking && keepPartial && !options.inPlace) {
        emit({ type: 'kept', path: chosen + PART_SUFFIX }); // interrupted during the check
      }
      throw err;
    }
    verifiedBytes = output.completedBytes;
    if (output.trusted) {
      emit({ type: 'log', level: 'info', message: 'The files are unchanged since they were completed, so they were not checked again' });
    } else if (output.damagedFiles !== undefined && output.damagedFiles.length > 0) {
      const names = nameSome(output.damagedFiles.map((p) => p || metadata.name));
      emit({ type: 'log', level: 'warning', message: `Pieces missing or damaged in ${names}; downloading them again` });
    }
    return chosen;
  };
  /** Bytes downloaded by this run, not an earlier one. */
  const newBytes = (): number => verifiedBytes - (output?.completedBytes ?? 0);
  // Before the first announce, which says how much is left.
  let outputPath = torrent && (await chooseOutput(torrent));

  const log: Log = (message, level) => emit({ type: 'log', level, message });
  const peerId = generatePeerId();
  const seed = options.seed === true && options.uploadLimit !== 0;
  let uploadedBytes = 0;
  const describe = (result: DownloadResult, { name, isMultiFile }: TorrentMetadata): ClientResult => ({
    ...result,
    name,
    isMultiFile,
    uploadedBytes,
    elapsedMs: Date.now() - started,
  });
  const isComplete = (): boolean => torrent !== undefined && verifiedBytes === torrent.length;
  if (torrent && output && outputPath !== undefined && isComplete() && !seed) {
    // An earlier run had every piece, so nobody needs to be contacted.
    const result = describe(await downloadTorrent(torrent, [], { outputPath, output, peerId, upload: false }), torrent);
    emit({ type: 'complete', result });
    return result;
  }
  const listener = options.listen ? await openListener(infoHash, torrent?.pieceHashes.length, peerId, options, log) : undefined;
  const port = listener?.port ?? (options.port || DEFAULT_PORT);

  // A tracker may list us back to ourselves; skip our own address on loopback.
  const notSelf = (peer: PeerAddress): boolean => !(peer.port === port && isLoopbackIp(peer.ip));
  const newPool = (): PeerPool => new PeerPool({ ...options.reconnect, accept: notSelf });
  let pool = newPool();
  let activePeers = 0;
  const wantMorePeers = (): boolean => !isComplete() && activePeers < DEFAULT_LOW_PEER_THRESHOLD;

  // Peers of a private torrent may come only from its trackers (BEP 27).
  const udp = options.udp ?? true;
  const useDht = udp && options.dht !== undefined && options.dht !== false && !torrent?.isPrivate;
  /** Resolves once any source has given us a peer to try. */
  let onFirstPeers: () => void = () => undefined;
  const firstPeers = new Promise<void>((resolve) => (onFirstPeers = resolve));
  const addPeers = (peers: PeerAddress[], source: PeerSource): number => {
    const added = pool.add(peers, source);
    if (added > 0) {
      onFirstPeers();
    }
    return added;
  };
  const dht = useDht
    ? new DhtPeerFinder(infoHash, {
        bootstrap: [
          ...((typeof options.dht === 'object' ? options.dht.bootstrap : undefined) ?? DEFAULT_DHT_BOOTSTRAP),
          ...(source.nodes ?? []),
        ],
        onPeers: (peers) => {
          if (!torrent?.isPrivate) {
            addPeers(peers, 'dht');
          }
        },
        wantMorePeers,
        // A magnet link's torrent may be private until its metadata says otherwise.
        announcePort: () => (torrent && !torrent.isPrivate ? listener?.publicPort : undefined),
        log,
      })
    : undefined;

  /** Every peer a tracker gave us: the only ones allowed once a magnet link turns out to be private. */
  const trackerPeers = new PeerPool();

  let announcer: Announcer | undefined;
  const portMapper =
    listener && udp && options.mapPort
      ? new PortMapper({
          ...(typeof options.mapPort === 'object' && options.mapPort),
          port: listener.port,
          log,
          onMapped: (externalPort) => {
            if (listener.publicPort !== externalPort) {
              listener.publicPort = externalPort;
              dht?.announceNow();
              announcer?.requestMorePeers(); // correct the port we announced at the start
            }
          },
        })
      : undefined;
  /** Set once the download starts: its pieces, files and peers. */
  let downloadSnapshot: (() => DownloadSnapshot) | undefined;
  const startedAt = new Date().toISOString();
  const snapshot = (): LiveDetail => {
    const external = listener && listener.publicPort !== listener.port ? listener.publicPort : undefined;
    const dhtDetail = dht?.snapshot();
    return {
      startedAt,
      runDownloadedBytes: newBytes(),
      runUploadedBytes: uploadedBytes,
      wastedBytes: 0,
      corruptPieces: 0,
      ...(listener !== undefined && { port: listener.port }),
      ...(external !== undefined && { externalPort: external }),
      knownPeers: pool.size,
      peerList: [],
      trackerList: announcer?.snapshot() ?? [],
      ...(dhtDetail !== undefined && { dht: dhtDetail }),
      ...downloadSnapshot?.(),
    };
  };
  let last: { at: number; detail: LiveDetail } | undefined;
  emit({
    type: 'snapshot',
    snapshot: (fresh = false) => {
      const now = Date.now();
      if (fresh || !last || now - last.at >= SNAPSHOT_MAX_AGE_MS) last = { at: now, detail: snapshot() };
      return last.detail;
    },
  });
  let completed = false;
  let tick: NodeJS.Timeout | undefined;
  try {
    portMapper?.start();
    /** Why the trackers gave us nothing to start with. The DHT or incoming peers may still save the download. */
    let trackerError: Error | undefined;
    let trackerAnswered = false;
    let trackersDone: Promise<void> = Promise.resolve();
    try {
      const trackerTorrent = {
        infoHash,
        length: torrent?.length ?? 0, // `stats` always says what's left
        ...(source.announce !== undefined && { announce: source.announce }),
        ...(source.announceList !== undefined && { announceList: source.announceList }),
      };
      announcer = new Announcer(trackerTorrent, peerId, {
        port: () => listener?.publicPort ?? port,
        udp,
        stats: () => ({
          uploaded: uploadedBytes,
          downloaded: newBytes(),
          left: torrent ? torrent.length - verifiedBytes : UNKNOWN_LEFT,
        }),
        onPeers: (peers, url) => {
          trackerPeers.add(peers, 'tracker');
          const added = addPeers(peers, 'tracker');
          log(`Tracker ${url} returned ${peers.length} peer${peers.length === 1 ? '' : 's'} (${added} new or retried)`, 'info');
        },
        wantMorePeers,
        log,
        keepTrying: dht !== undefined,
        ...(options.trackerTimeoutMs !== undefined && { timeoutMs: options.trackerTimeoutMs }),
        ...(options.trackerRetryDelaysMs !== undefined && { firstRetryDelaysMs: options.trackerRetryDelaysMs }),
        ...(options.minAnnounceGapMs !== undefined && { minAnnounceGapMs: options.minAnnounceGapMs }),
        ...(options.trackerFailureBackoffMs !== undefined && { failureBackoffMs: options.trackerFailureBackoffMs }),
      });
      trackersDone = announcer.start(options.signal).then(
        (found) => {
          trackerAnswered = true;
          const peers = found.filter(notSelf);
          emit({ type: 'peers', count: peers.length });
          if (peers.length === 0) {
            trackerError = new Error('Tracker returned no peers');
          }
        },
        (err: Error) => {
          trackerError = err;
        },
      );
    } catch (err) {
      trackerError = err as Error; // no tracker we can use
    }

    addPeers(source.peers, 'magnet');
    dht?.start();
    // Don't let a slow tracker hold up peers we already have.
    await Promise.race([trackersDone, firstPeers]);
    if (options.signal?.aborted) {
      throw trackerError ?? new Error('Download aborted');
    }
    // With the DHT there may be peers later. With only a listener, peers can
    // still reach us if a tracker answered, since it now lists us.
    const canWait = dht !== undefined || (listener !== undefined && trackerAnswered);
    if (trackerError && !canWait && pool.size === 0 && !isComplete()) {
      throw trackerError as Error;
    }

    if (!torrent || outputPath === undefined) {
      const rawInfo = await fetchMetadata({
        infoHash,
        peerId,
        pool,
        timeoutMs: options.peerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS,
        onPeersLow: () => {
          announcer?.requestMorePeers();
          dht?.requestMorePeers();
        },
        log,
        ...(listener !== undefined && { incoming: listener }),
        ...(options.signal !== undefined && { signal: options.signal }),
        ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
      }).catch((err: Error) => {
        throw trackerError && pool.size === 0 && !options.signal?.aborted
          ? new Error(`${err.message}. ${trackerError.message}`)
          : err;
      });
      torrent = parseMetadata(rawInfo);
      const known = pool;
      // Start over with every address: a peer that failed to send metadata may still have pieces.
      pool = newPool();
      if (torrent.isPrivate) {
        // Only now do we know that peers may come only from the trackers (BEP 27).
        await dht?.stop();
        pool.addFrom(trackerPeers);
      } else {
        pool.addFrom(known);
        dht?.announceNow();
      }
      listener?.setNumPieces(torrent.pieceHashes.length);
      outputPath = await chooseOutput(torrent, rawInfo);
    }
    const metadata = torrent;

    let latest: DownloadProgress | undefined;
    const emitProgress = (): void => {
      if (!latest) return;
      const waiting = latest.activePeers === 0 && latest.completedPieces < latest.totalPieces;
      const next = waiting ? announcer?.nextAnnounceAt() : undefined;
      emit({
        type: 'progress',
        progress: {
          ...latest,
          uploadedBytes,
          ...(completed && { seeding: true as const }),
          ...(next !== undefined && { nextAnnounceInMs: Math.max(0, next - Date.now()) }),
        },
      });
    };
    tick = setInterval(emitProgress, PROGRESS_TICK_MS);

    let clientResult: ClientResult | undefined;
    await downloadTorrent(metadata, [], {
      outputPath,
      ...(output !== undefined && { output }),
      peerId,
      pool,
      onPeersLow: () => {
        if (wantMorePeers()) {
          announcer?.requestMorePeers();
          dht?.requestMorePeers();
        }
      },
      upload: options.uploadLimit !== 0 && { ...(options.uploadLimit !== undefined && { limit: options.uploadLimit }) },
      onUpload: (bytes) => {
        uploadedBytes += bytes;
      },
      seed,
      onComplete: (result) => {
        completed = true;
        clientResult = describe(result, metadata);
        emit({ type: 'complete', result: clientResult });
        if (seed && newBytes() > 0) {
          void announcer?.announceCompleted();
        }
      },
      onProgress: (progress) => {
        latest = progress;
        verifiedBytes = progress.downloadedBytes;
        activePeers = progress.activePeers;
        emitProgress();
      },
      log,
      inspect: (describeDownload) => (downloadSnapshot = describeDownload),
      pex: !metadata.isPrivate,
      ...(listener !== undefined && { incoming: listener }),
      ...(options.signal !== undefined && { signal: options.signal }),
      ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
      ...(options.peerTimeoutMs !== undefined && { peerTimeoutMs: options.peerTimeoutMs }),
    }).catch((err: Error) => {
      // Nobody ever gave us a peer: say what went wrong with the trackers instead.
      if (err instanceof PeersExhaustedError && trackerError && pool.size === 0 && newBytes() === 0) {
        throw new Error(`No peers found${dht ? ' (the DHT found none either)' : ''}. ${trackerError.message}`);
      }
      throw err;
    });
    return { ...(clientResult as unknown as ClientResult), uploadedBytes };
  } finally {
    clearInterval(tick);
    // A torrent that was complete from the start isn't a completed download (BEP 3).
    // After seeding, the trackers have already heard `completed`.
    const event = completed && !seed && newBytes() > 0 ? 'completed' : 'stopped';
    await Promise.all([announcer?.stop(event), dht?.stop(), listener?.close(), portMapper?.stop(), output?.writer.abort()]);
    if (output?.writer.isPartialKept) {
      emit({ type: 'kept', path: output.writer.writePath });
    }
  }
}

/** Parses metadata received from a peer. It matches the info hash, but whoever made the link chose that. */
function parseMetadata(rawInfo: Buffer): TorrentMetadata {
  try {
    const torrent = parseInfo(rawInfo);
    if (torrent.isMultiFile) {
      validateFilePaths(torrent.files);
    }
    return torrent;
  } catch (err) {
    throw new Error(`Could not use the torrent's metadata: ${errorMessage(err)}`);
  }
}

/** Starts listening for peers. Not being able to is only a warning: we can still connect to others. */
async function openListener(
  infoHash: Buffer,
  numPieces: number | undefined,
  peerId: Buffer,
  options: ClientOptions,
  log: Log,
): Promise<PeerListener | undefined> {
  const port = options.port ?? DEFAULT_PORT;
  try {
    const listener = await PeerListener.open({
      port,
      infoHash,
      peerId,
      ...(numPieces !== undefined && { numPieces }),
      log,
      ...(typeof options.listen === 'object' && options.listen.host !== undefined && { host: options.listen.host }),
    });
    log(`Listening for peers on port ${listener.port}${port !== 0 && listener.port !== port ? ` (port ${port} is not available)` : ''}`, 'info');
    return listener;
  } catch (err) {
    log(`Not accepting incoming peers: ${errorMessage(err)}`, 'warning');
    return undefined;
  }
}
