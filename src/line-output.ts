import * as path from 'path';
import { ClientEvent, ClientProgress } from './client';
import { CheckProgress } from './downloader';
import { formatBytes, formatDuration, formatProgressLine, formatSpeed } from './format';
import { LogLevel } from './log';
import { SpeedMeter, TorrentSession } from './session';
import { printable, Theme } from './theme';
import { errorLines } from './wording';

export interface ProgressDisplayOptions {
  write: (text: string) => void;
  /** Rewrite one line in place (terminal) instead of printing a line per update (logs, pipes). */
  isTTY: boolean;
  theme?: Theme;
  /** Put in front of every line. */
  prefix?: string;
  /** Minimum time between updates. Default 500 ms on a TTY, 5 s otherwise. */
  intervalMs?: number;
  now?: () => number;
}

/** Throttled progress output with a moving-average download speed. */
export class ProgressDisplay {
  private readonly meter = new SpeedMeter();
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
      this.meter.reset(); // from now on, the speed is that of uploading
    }
    this.latest = progress;
    this.dirty = true;
    this.meter.add(time, progress.seeding ? progress.uploadedBytes : progress.downloadedBytes);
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
    return this.meter.speed();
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
    const line = (this.options.prefix ?? '') + formatProgressLine(this.latest, this.speed(), this.options.theme);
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

export interface OutputOptions {
  stdout: { write(text: string): unknown; isTTY?: boolean };
  stderr: { write(text: string): unknown };
  theme: Theme;
  errTheme: Theme;
  /** 0, 1, or 2, as `-v` counts. */
  verbose: number;
  seed: boolean;
  /** Keep partial downloads that don't finish. */
  keep: boolean;
}

/** How the CLI shows what happens to its torrents. */
export interface CliOutput {
  event(session: TorrentSession, event: ClientEvent): void;
  /** A torrent's client has returned or failed. */
  finished(session: TorrentSession, interrupted: boolean): void;
  /** A message from the CLI itself, such as that Ctrl+C was pressed. */
  notice(text: string): void;
  /** A log line about what every torrent shares (the port, the router, the DHT), shown as a torrent's would be. */
  networkLog(level: LogLevel, message: string): void;
  /** Every torrent has finished. */
  close(): void;
}

/**
 * Output as lines, each printed once: progress in place on a terminal for a
 * single torrent, and a line every few seconds otherwise. With several
 * torrents, every line starts with the torrent's name.
 */
export class LineOutput implements CliOutput {
  private readonly displays = new Map<TorrentSession, ProgressDisplay>();
  private readonly peerFailures: PeerFailureSummary;
  private lastCheckShown = -Infinity;

  constructor(
    private readonly sessions: readonly TorrentSession[],
    private readonly options: OutputOptions,
  ) {
    this.peerFailures = new PeerFailureSummary((message) => this.printLog(undefined, 'info', message));
  }

  event(session: TorrentSession, event: ClientEvent): void {
    const { stdout, theme } = this.options;
    const p = this.prefix(session);
    switch (event.type) {
      case 'checking':
        this.onCheck(session, event.progress);
        break;
      case 'complete': {
        this.display(session).finish();
        const { result } = event;
        const seconds = Math.max(result.elapsedMs, 1) / 1000;
        stdout.write(
          `${p}${theme.good('Done:')} saved ${printable(result.outputPath)}${result.isMultiFile ? path.sep : ''} (${formatBytes(result.totalBytes)}) ` +
            `in ${formatDuration(result.elapsedMs)}, average ${formatSpeed((result.totalBytes - result.resumedBytes) / seconds)}\n`,
        );
        if (this.options.seed) {
          stdout.write(`${p}Seeding to other peers. Press Ctrl+C to stop.\n`);
        }
        break;
      }
      case 'magnet': {
        const name = printable(event.magnet.displayName ?? '');
        stdout.write(`${p}Fetching metadata for ${theme.name(name || event.magnet.infoHashHex)} from peers...\n`);
        break;
      }
      case 'metadata': {
        const { torrent } = event;
        const fileCount = torrent.files.filter((f) => !f.padding).length;
        stdout.write(
          `${p}${theme.label('Torrent:')}   ${theme.name(printable(torrent.name))}\n` +
            `${p}${theme.label('Size:')}      ${formatBytes(torrent.length)} (${torrent.pieceHashes.length} pieces of ${formatBytes(torrent.pieceLength)})\n` +
            (torrent.isMultiFile ? `${p}${theme.label('Files:')}     ${fileCount}\n` : '') +
            `${p}${theme.label('Saving to:')} ${printable(event.outputPath)}${torrent.isMultiFile ? path.sep : ''}\n`,
        );
        break;
      }
      case 'peers':
        this.display(session).finish(); // the download may already be running with peers from the DHT
        stdout.write(`${p}Tracker returned ${event.count} peer${event.count === 1 ? '' : 's'}\n`);
        break;
      case 'progress':
        this.display(session).update(event.progress);
        break;
      case 'log':
        this.showLog(session, event.level, event.message);
        break;
      case 'kept':
        break;
    }
  }

  finished(session: TorrentSession, interrupted: boolean): void {
    const { stdout, stderr, errTheme } = this.options;
    const p = this.prefix(session);
    if (!this.sessions.some((other) => other !== session && other.isActive)) {
      this.peerFailures.flush();
    }
    this.display(session).finish();
    if (session.status === 'done') {
      if (this.options.seed) {
        stdout.write(`${p}Uploaded ${formatBytes(session.result?.uploadedBytes ?? 0)} in total.\n`);
      }
      return;
    }
    stderr.write(
      session.status === 'stopped' ? `${p}Download interrupted.\n` : `${p}${errorLines(session.failedWith, errTheme, 'run the same command again')}\n`,
    );
    if (session.keptPath !== undefined) {
      stderr.write(`${p}The partial download is kept in ${printable(session.keptPath)}. Run the same command again to continue it.\n`);
    } else if (interrupted && !this.options.keep) {
      stderr.write(`${p}The partial download was removed.\n`);
    }
  }

  networkLog(level: LogLevel, message: string): void {
    this.showLog(undefined, level, message);
  }

  notice(text: string): void {
    this.displays.forEach((display) => display.finish());
    this.options.stderr.write(`\n${text}\n`);
  }

  close(): void {
    this.peerFailures.flush();
    this.displays.forEach((display) => display.finish());
  }

  private prefix(session: TorrentSession): string {
    return this.sessions.length > 1 ? `${this.options.theme.name(`[${session.name}]`)} ` : '';
  }

  private get isTTY(): boolean {
    return this.options.stdout.isTTY === true && this.sessions.length === 1;
  }

  private display(session: TorrentSession): ProgressDisplay {
    let display = this.displays.get(session);
    if (!display) {
      display = new ProgressDisplay({
        write: (text) => this.options.stdout.write(text),
        isTTY: this.isTTY,
        theme: this.options.theme,
        prefix: this.prefix(session),
      });
      this.displays.set(session, display);
    }
    return display;
  }

  /** Log lines appear with `-v`; single peer failures only with `-vv`. */
  private showLog(session: TorrentSession | undefined, level: LogLevel, message: string): void {
    if (level === 'peer-failure' && this.options.verbose === 1) {
      this.peerFailures.add();
    } else if (this.options.verbose > 0) {
      this.printLog(session, level, message);
    }
  }

  private printLog(session: TorrentSession | undefined, level: LogLevel, message: string): void {
    const { errTheme, stderr } = this.options;
    const label = level === 'warning' ? errTheme.warning('warning:') : errTheme.dim('info:');
    const write = (): void => void stderr.write(`${session ? this.prefix(session) : ''}${label} ${printable(message)}\n`);
    const display = session ? this.display(session) : this.displays.values().next().value;
    if (display) {
      display.interrupt(write);
    } else {
      write();
    }
  }

  private onCheck(session: TorrentSession, { checkedPieces, totalPieces, validPieces }: CheckProgress): void {
    const { stdout } = this.options;
    const p = this.prefix(session);
    const { isTTY } = this;
    if (checkedPieces === totalPieces) {
      stdout.write(`${isTTY ? '\r\x1b[2K' : ''}${p}Resuming: ${validPieces} of ${totalPieces} pieces already downloaded\n`);
    } else if (Date.now() - this.lastCheckShown >= (isTTY ? 500 : 5000)) {
      this.lastCheckShown = Date.now();
      const line = `${p}Checking the partial download: ${Math.floor((checkedPieces / totalPieces) * 100)}%`;
      stdout.write(isTTY ? `\r\x1b[2K${line}` : `${line}\n`);
    }
  }
}
