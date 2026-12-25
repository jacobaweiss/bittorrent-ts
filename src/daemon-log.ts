import { appendFileSync, renameSync, rmSync, statSync } from 'fs';
import { LogLevel } from './log';
import { printable } from './theme';

/** The log is rotated when it reaches this size. */
export const MAX_LOG_BYTES = 5 * 1024 * 1024;
/** Old logs kept: `daemon.log.1` to `daemon.log.3`. */
export const KEPT_LOGS = 3;

export interface LogLine {
  time: string;
  level: LogLevel;
  /** Short info hash of the torrent it's about, if any. */
  torrent?: string;
  message: string;
  /** For the log only: the screens say it in other words, or it takes care of itself. */
  technical?: true;
}

/** 0: info and warnings, plus peer-failure summaries; 1: the same; 2: also every failed peer. */
export type DaemonVerbosity = 0 | 1 | 2;

/**
 * The daemon's log file. Written synchronously, so that nothing is lost when
 * the process dies, and so that the order is always right; the daemon logs
 * little enough for that.
 */
export class DaemonLog {
  private readonly listeners = new Set<(line: LogLine) => void>();
  /** Bytes in the current file: read once, then counted, rather than asked of the disk per line. */
  private size: number | undefined;

  constructor(
    readonly file: string,
    public verbosity: DaemonVerbosity = 0,
    private readonly maxBytes = MAX_LOG_BYTES,
    private readonly now: () => Date = () => new Date(),
  ) {}

  write(level: LogLevel, message: string, torrent?: string, { technical = false } = {}): void {
    if (level === 'peer-failure' && this.verbosity < 2) {
      return;
    }
    const line: LogLine = { time: this.now().toISOString(), level, ...(torrent !== undefined && { torrent }), message: printable(message), ...(technical && { technical: true as const }) };
    const text = `${line.time} ${level.padEnd(7)} ${torrent !== undefined ? `[${torrent}] ` : ''}${line.message}\n`;
    try {
      this.rotateIfNeeded();
      appendFileSync(this.file, text, { mode: 0o600 });
      this.size = (this.size ?? 0) + Buffer.byteLength(text);
    } catch {
      // A full disk must not stop the daemon.
    }
    this.listeners.forEach((listener) => listener(line));
  }

  /** Also send every line written to `listener`. Returns a function that stops it. */
  subscribe(listener: (line: LogLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private rotateIfNeeded(): void {
    if (this.size === undefined) {
      try {
        this.size = statSync(this.file).size;
      } catch {
        this.size = 0; // not there yet
      }
    }
    if (this.size < this.maxBytes) return;
    rmSync(`${this.file}.${KEPT_LOGS}`, { force: true });
    for (let i = KEPT_LOGS - 1; i >= 1; i -= 1) {
      try {
        renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      } catch {
        // not there yet
      }
    }
    renameSync(this.file, `${this.file}.1`);
    this.size = 0;
  }
}
