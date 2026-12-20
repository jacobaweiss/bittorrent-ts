#!/usr/bin/env node
import * as path from 'path';
import { parseArgs } from 'util';
import { ClientEvent, ClientProgress, downloadFromMagnetLink, downloadFromTorrentFile } from './client';
import { parseHostPort } from './dht';
import { CheckProgress, DEFAULT_PEER_TIMEOUT_MS } from './downloader';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { ColorLevel, chooseColorLevel, createTheme, PLAIN_THEME, printable, Theme } from './theme';
import { DEFAULT_PORT } from './tracker';

export const USAGE = `Usage: bittorrent-ts <torrent-file> [options]
       bittorrent-ts '<magnet-link>' [options]

Download a single-file or multi-file torrent, from a .torrent file or a
magnet link (in quotes, since it contains &). Peers come from HTTP(S)
and UDP trackers, the DHT, peer exchange, and peers that connect to you.

Options:
  -o, --out <path>     Output file, or an existing directory to save into
                       (default: ./<torrent name>). A multi-file torrent is
                       always saved in a <torrent name> directory inside it.
  -p, --port <number>  Port to accept peers on and report to trackers
                       (default: ${DEFAULT_PORT}). If it's taken, the next free one
                       of the 10 after it is used. 0 picks any free port.
  --no-dht             Don't look for peers in the DHT. UDP trackers are still
                       used; see --no-udp.
  --no-udp             Send no UDP traffic: no DHT, no UDP trackers, and no
                       port mapping
  --no-port-mapping    Don't ask the router to forward the port to this computer
  --dht-bootstrap <host:port>
                       DHT node to start from instead of the well-known ones
                       (can be repeated)
  --no-keep            Delete the partial download when interrupted or on failure,
                       instead of keeping it to be resumed
  --peer-timeout <s>   Give up after this many seconds with no connected peer
                       (default: ${DEFAULT_PEER_TIMEOUT_MS / 1000})
  --upload-limit <n>   Upload at most this many KiB per second to other peers
                       (default: no limit). 0 turns uploading off.
  --seed               Keep uploading after the download ends, until Ctrl+C
  -v, --verbose        Print details about peers, trackers, and the DHT. Twice
                       (-vv) also lists every peer connection that fails.
  --no-color           Don't use color (also: set NO_COLOR)
  -h, --help           Show this help

Press Ctrl+C to stop. Run the same command again to continue the download.
`;

export class UsageError extends Error {}

export interface CliArgs {
  help: boolean;
  /** 0: only results and errors, 1: details, 2: also every peer that fails. */
  verbose: number;
  color: boolean;
  /** A `.torrent` file or a magnet link. */
  torrentPath?: string;
  out?: string;
  port: number;
  dht: boolean;
  udp: boolean;
  /** Ask the router to forward the port. */
  mapPort: boolean;
  /** Keep the partial download if it doesn't finish. */
  keep: boolean;
  /** `host:port` of DHT nodes to start from; undefined means the well-known ones. */
  dhtBootstrap?: string[];
  /** KiB per second; 0 means no uploading, undefined no limit. */
  uploadLimit?: number;
  /** Keep uploading once the download is complete. */
  seed: boolean;
  /** Seconds; undefined means the default. */
  peerTimeout?: number;
}

/** Parses command-line arguments (without the `node script` prefix). */
export function parseCliArgs(argv: string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        out: { type: 'string', short: 'o' },
        port: { type: 'string', short: 'p' },
        'peer-timeout': { type: 'string' },
        'no-dht': { type: 'boolean' },
        'no-udp': { type: 'boolean' },
        'no-port-mapping': { type: 'boolean' },
        'no-keep': { type: 'boolean' },
        'upload-limit': { type: 'string' },
        seed: { type: 'boolean' },
        'dht-bootstrap': { type: 'string', multiple: true },
        verbose: { type: 'boolean', short: 'v', multiple: true },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals, tokens } = parsed;

  // `-out=x` is valid short-option syntax for `-o` with the value `ut=x`, which
  // silently produces a nonsense output name. Catch the single-dash long form.
  for (const token of tokens) {
    if (token.kind !== 'option' || !token.inlineValue || token.value === undefined) {
      continue;
    }
    const longName = token.name === 'out' ? 'out' : token.name === 'port' ? 'port' : undefined;
    const rest = longName?.slice(1);
    if (longName && token.rawName === `-${longName[0]}` && token.value.startsWith(`${rest}=`)) {
      const value = token.value.slice(`${rest}=`.length);
      throw new UsageError(
        `"-${longName}=${value}" was read as "-${longName[0]} ${token.value}". ` +
          `Use "--${longName}=${value}" or "-${longName[0]} ${value}"`,
      );
    }
  }
  const help = values.help === true;
  const color = values['no-color'] !== true;
  const verbose = Math.min(values.verbose?.length ?? 0, 2);

  let port = DEFAULT_PORT;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535) {
      throw new UsageError(`Invalid port "${values.port}": must be an integer from 0 to 65535`);
    }
  }
  let peerTimeout: number | undefined;
  const rawTimeout = values['peer-timeout'];
  if (rawTimeout !== undefined) {
    peerTimeout = Number(rawTimeout);
    if (!/^\d+$/.test(rawTimeout) || peerTimeout < 1) {
      throw new UsageError(`Invalid peer timeout "${rawTimeout}": must be a whole number of seconds, at least 1`);
    }
  }
  let uploadLimit: number | undefined;
  const rawLimit = values['upload-limit'];
  if (rawLimit !== undefined) {
    uploadLimit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(uploadLimit * 1024)) {
      throw new UsageError(`Invalid upload limit "${rawLimit}": must be a whole number of KiB per second`);
    }
  }
  const seed = values.seed === true;
  if (seed && uploadLimit === 0) {
    throw new UsageError('--seed cannot be used with --upload-limit 0, which turns uploading off');
  }
  const udp = values['no-udp'] !== true;
  const mapPort = udp && values['no-port-mapping'] !== true;
  const keep = values['no-keep'] !== true;
  const dht = udp && values['no-dht'] !== true;
  const dhtBootstrap = values['dht-bootstrap'];
  try {
    dhtBootstrap?.forEach(parseHostPort);
  } catch (err) {
    throw new UsageError(`--dht-bootstrap: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (help) {
    return { help, verbose, color, port, dht, udp, mapPort, keep, seed };
  }
  if (positionals.length === 0) {
    throw new UsageError('Missing <torrent-file> argument (or a magnet link)');
  }
  if (positionals.length > 1) {
    throw new UsageError(`Expected one <torrent-file>, got ${positionals.length}: ${positionals.join(' ')}`);
  }
  const source = positionals[0] as string;
  if (isMagnetLink(source)) {
    try {
      parseMagnetLink(source);
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
  }
  if (values.out === '') {
    throw new UsageError('--out must not be empty');
  }
  return {
    help,
    verbose,
    color,
    port,
    dht,
    udp,
    mapPort,
    keep,
    seed,
    torrentPath: source,
    ...(values.out !== undefined && { out: values.out }),
    ...(uploadLimit !== undefined && { uploadLimit }),
    ...(peerTimeout !== undefined && { peerTimeout }),
    ...(dhtBootstrap !== undefined && { dhtBootstrap }),
  };
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

/** Formats a byte count with binary units, e.g. `12.3 MiB`. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${UNITS[unit]}`;
}

/** Formats milliseconds as `m:ss` or `h:mm:ss`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

const BAR_WIDTH = 20;

/**
 * One progress line. Without color (and so possibly without Unicode), e.g. `[#####...] 45.2%  12.3 MiB / 27.2 MiB  1.2 MiB/s  ETA 0:12  6 peers`.
 */
export function formatProgressLine(progress: ClientProgress, bytesPerSecond: number, theme: Theme = PLAIN_THEME): string {
  const peerCount = `${progress.activePeers} peer${progress.activePeers === 1 ? '' : 's'}`;
  const uploaded = theme.upload(`uploaded ${formatBytes(progress.uploadedBytes)}`);
  if (progress.seeding) {
    return `${theme.good('Seeding:')} ${uploaded}  ${formatSpeed(bytesPerSecond)}  ${peerCount}`;
  }
  const fraction = progress.totalBytes === 0 ? 1 : progress.downloadedBytes / progress.totalBytes;
  const filled = Math.round(fraction * BAR_WIDTH);
  const bar =
    theme.level === 0
      ? `[${'#'.repeat(filled)}${'.'.repeat(BAR_WIDTH - filled)}]`
      : theme.bar(fraction, BAR_WIDTH, fraction === 1 ? 'good' : 'download');
  const remaining = progress.totalBytes - progress.downloadedBytes;
  const eta = bytesPerSecond > 0 ? formatDuration((remaining / bytesPerSecond) * 1000) : '--:--';
  const peers =
    progress.activePeers === 0 && progress.nextAnnounceInMs !== undefined
      ? theme.warning(`waiting for peers (next announce in ${formatDuration(progress.nextAnnounceInMs)})`)
      : peerCount;
  return (
    `${bar} ${theme.heading(`${(fraction * 100).toFixed(1).padStart(5)}%`)}  ` +
    `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}  ` +
    `${theme.download(formatSpeed(bytesPerSecond))}  ${theme.label('ETA')} ${eta}  ${peers}` +
    (progress.uploadedBytes > 0 ? `  ${uploaded}` : '')
  );
}

export interface ProgressDisplayOptions {
  write: (text: string) => void;
  /** Rewrite one line in place (terminal) instead of printing a line per update (logs, pipes). */
  isTTY: boolean;
  theme?: Theme;
  /** Minimum time between updates. Default 500 ms on a TTY, 5 s otherwise. */
  intervalMs?: number;
  now?: () => number;
}

const SPEED_WINDOW_MS = 5000;

/** Throttled progress output with a moving-average download speed. */
export class ProgressDisplay {
  private readonly samples: Array<{ time: number; bytes: number }> = [];
  private lastRender = -Infinity;
  private lineOpen = false;
  private latest: ClientProgress | undefined;
  /** Whether `latest` has changed since it was last rendered. */
  private dirty = false;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: ProgressDisplayOptions) {
    this.intervalMs = options.intervalMs ?? (options.isTTY ? 500 : 5000);
    this.now = options.now ?? Date.now;
  }

  update(progress: ClientProgress): void {
    const time = this.now();
    if (progress.seeding && !this.latest?.seeding) {
      this.samples.length = 0; // from now on, the speed is that of uploading
    }
    this.latest = progress;
    this.dirty = true;
    this.samples.push({ time, bytes: progress.seeding ? progress.uploadedBytes : progress.downloadedBytes });
    while (this.samples.length > 2 && (this.samples[0] as { time: number }).time < time - SPEED_WINDOW_MS) {
      this.samples.shift();
    }
    if (time - this.lastRender >= this.intervalMs) {
      this.render(time);
    }
  }

  /** Prints something else, then shows the progress line again below it. */
  interrupt(print: () => void): void {
    if (!this.lineOpen) {
      print();
      return;
    }
    this.options.write('\r\x1b[2K');
    print();
    this.render(this.now());
  }

  /** Bytes per second over the recent window. */
  speed(): number {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.time <= first.time) {
      return 0;
    }
    return ((last.bytes - first.bytes) / (last.time - first.time)) * 1000;
  }

  /** Renders the latest state (if not already shown) and ends the progress line. */
  finish(): void {
    if (this.dirty) {
      this.render(this.now());
    }
    if (this.lineOpen) {
      this.options.write('\n');
      this.lineOpen = false;
    }
  }

  private render(time: number): void {
    if (!this.latest) {
      return;
    }
    this.lastRender = time;
    this.dirty = false;
    const line = formatProgressLine(this.latest, this.speed(), this.options.theme);
    if (this.options.isTTY) {
      this.options.write(`\r\x1b[2K${line}`);
      this.lineOpen = true;
    } else {
      this.options.write(`${line}\n`);
    }
  }
}

/** Sum up failed peers this often. */
export const PEER_FAILURE_SUMMARY_MS = 30_000;

/** Counts failed peers, and reports the total now and then instead of each one. */
export class PeerFailureSummary {
  private count = 0;
  private since = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly print: (message: string) => void,
    private readonly intervalMs = PEER_FAILURE_SUMMARY_MS,
  ) {}

  add(): void {
    if (this.count === 0) {
      this.since = Date.now();
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
    this.count += 1;
  }

  /** Reports what hasn't been reported yet, and stops the timer. */
  flush(): void {
    clearTimeout(this.timer);
    if (this.count > 0) {
      const seconds = Math.max(1, Math.round((Date.now() - this.since) / 1000));
      this.print(
        `${this.count} peer connection${this.count === 1 ? '' : 's'} failed in the last ${seconds} s ` +
          '(normal in a large swarm; -vv lists them)',
      );
      this.count = 0;
    }
  }
}

export interface CliIO {
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  /** Default: whatever the terminal supports. */
  colorLevel?: ColorLevel;
}

const SIGNAL_EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

function themeFor(io: CliIO, stream: { isTTY?: boolean }, color: boolean): Theme {
  const level = chooseColorLevel({ isTTY: stream.isTTY === true, disabled: !color });
  return createTheme(stream.isTTY && color ? (io.colorLevel ?? level) : 0);
}

/** `--help` with its headings and options highlighted. */
function colorUsage(theme: Theme): string {
  return USAGE.replace(/^(Usage|Options):/gm, (heading) => theme.heading(heading)).replace(
    /^(  )(-.*?)(?=  |$)/gm,
    (_line, indent: string, option: string) => indent + theme.download(option),
  );
}

/**
 * Runs the CLI and resolves with the process exit code: 0 on success, 1 on
 * error, 130/143 when interrupted by SIGINT/SIGTERM.
 */
export async function main(argv: string[], io: CliIO = process): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      const { error } = themeFor(io, io.stderr, !argv.includes('--no-color'));
      io.stderr.write(`${error('Error:')} ${err.message}\n\nRun "bittorrent-ts --help" for usage.\n`);
      return 1;
    }
    throw err;
  }
  if (args.help || args.torrentPath === undefined) {
    io.stdout.write(colorUsage(themeFor(io, io.stdout, args.color)));
    return 0;
  }
  const theme = themeFor(io, io.stdout, args.color);
  const errTheme = themeFor(io, io.stderr, args.color);

  const controller = new AbortController();
  let interrupted: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupted) {
      io.stderr.write('\nForcing exit.\n');
      process.exit(SIGNAL_EXIT_CODES[signal] ?? 1);
    }
    interrupted = signal;
    io.stderr.write(`\nReceived ${signal}, stopping (press Ctrl+C again to force)...\n`);
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const display = new ProgressDisplay({
    write: (text) => io.stdout.write(text),
    isTTY: io.stdout.isTTY === true,
    theme,
  });
  const printLog = (prefix: 'info' | 'warning', message: string): void =>
    display.interrupt(() =>
      io.stderr.write(`${prefix === 'warning' ? errTheme.warning('warning:') : errTheme.dim('info:')} ${printable(message)}\n`),
    );
  const peerFailures = new PeerFailureSummary((message) => printLog('info', message));
  let keptPath: string | undefined;
  let lastCheckShown = -Infinity;
  const onCheck = ({ checkedPieces, totalPieces, validPieces }: CheckProgress): void => {
    const isTTY = io.stdout.isTTY === true;
    if (checkedPieces === totalPieces) {
      io.stdout.write(`${isTTY ? '\r\x1b[2K' : ''}Resuming: ${validPieces} of ${totalPieces} pieces already downloaded\n`);
    } else if (Date.now() - lastCheckShown >= (isTTY ? 500 : 5000)) {
      lastCheckShown = Date.now();
      const line = `Checking the partial download: ${Math.floor((checkedPieces / totalPieces) * 100)}%`;
      io.stdout.write(isTTY ? `\r\x1b[2K${line}` : `${line}\n`);
    }
  };
  const onEvent = (event: ClientEvent): void => {
    switch (event.type) {
      case 'checking':
        onCheck(event.progress);
        break;
      case 'complete': {
        display.finish();
        const { result } = event;
        const seconds = Math.max(result.elapsedMs, 1) / 1000;
        io.stdout.write(
          `${theme.good('Done:')} saved ${result.outputPath}${result.isMultiFile ? path.sep : ''} (${formatBytes(result.totalBytes)}) ` +
            `in ${formatDuration(result.elapsedMs)}, average ${formatSpeed((result.totalBytes - result.resumedBytes) / seconds)}\n`,
        );
        if (args.seed) {
          io.stdout.write('Seeding to other peers. Press Ctrl+C to stop.\n');
        }
        break;
      }
      case 'kept':
        keptPath = event.path;
        break;
      case 'magnet': {
        const name = printable(event.magnet.displayName ?? '');
        io.stdout.write(`Fetching metadata for ${theme.name(name || event.magnet.infoHashHex)} from peers...\n`);
        break;
      }
      case 'metadata': {
        const { torrent } = event;
        const fileCount = torrent.files.filter((f) => !f.padding).length;
        io.stdout.write(
          `${theme.label('Torrent:')}   ${theme.name(printable(torrent.name))}\n` +
            `${theme.label('Size:')}      ${formatBytes(torrent.length)} (${torrent.pieceHashes.length} pieces of ${formatBytes(torrent.pieceLength)})\n` +
            (torrent.isMultiFile ? `${theme.label('Files:')}     ${fileCount}\n` : '') +
            `${theme.label('Saving to:')} ${printable(event.outputPath)}${torrent.isMultiFile ? path.sep : ''}\n`,
        );
        break;
      }
      case 'peers':
        display.finish(); // the download may already be running with peers from the DHT
        io.stdout.write(`Tracker returned ${event.count} peer${event.count === 1 ? '' : 's'}\n`);
        break;
      case 'progress':
        display.update(event.progress);
        break;
      case 'log':
        if (event.level === 'peer-failure' && args.verbose === 1) {
          peerFailures.add();
        } else if (args.verbose > 0) {
          printLog(event.level === 'warning' ? 'warning' : 'info', event.message);
        }
        break;
    }
  };

  try {
    const start = isMagnetLink(args.torrentPath) ? downloadFromMagnetLink : downloadFromTorrentFile;
    const result = await start(args.torrentPath, {
      port: args.port,
      listen: true,
      udp: args.udp,
      mapPort: args.mapPort,
      keepPartial: args.keep,
      seed: args.seed,
      ...(args.uploadLimit !== undefined && { uploadLimit: args.uploadLimit * 1024 }),
      dht: args.dht && (args.dhtBootstrap ? { bootstrap: args.dhtBootstrap } : true),
      signal: controller.signal,
      ...(args.peerTimeout !== undefined && { peerTimeoutMs: args.peerTimeout * 1000 }),
      onEvent,
      ...(args.out !== undefined && { out: args.out }),
    });
    peerFailures.flush();
    display.finish();
    if (args.seed) {
      io.stdout.write(`Uploaded ${formatBytes(result.uploadedBytes)} in total.\n`);
    }
    return 0;
  } catch (err) {
    peerFailures.flush();
    display.finish();
    io.stderr.write(interrupted ? 'Download interrupted.\n' : `${errTheme.error('Error:')} ${err instanceof Error ? err.message : String(err)}\n`);
    if (keptPath !== undefined) {
      io.stderr.write(`The partial download is kept in ${keptPath}. Run the same command again to continue it.\n`);
    } else if (interrupted && !args.keep) {
      io.stderr.write('The partial download was removed.\n');
    }
    return interrupted ? (SIGNAL_EXIT_CODES[interrupted] ?? 1) : 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (require.main === module) {
  // Set exitCode rather than calling process.exit(), so a leaked socket or
  // timer would show up as a hang instead of being masked.
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
