import * as path from 'path';
import { ClientEvent } from './client';
import { formatBytes, formatDuration, formatRate, formatSize } from './format';
import { CliOutput, OutputOptions, PeerFailureSummary } from './line-output';
import { LogLevel } from './log';
import { TorrentSession } from './session';
import { printable, Theme } from './theme';
import { truncate, visibleWidth } from './text-width';
import { renderCompact, renderFull, spread, totalSpeeds, TorrentRow } from './torrent-rows';
import { errorLines, stateCounts } from './wording';

/** How often the dashboard is drawn again. */
export const DASHBOARD_REFRESH_MS = 500;

export interface DashboardView {
  sessions: readonly TorrentSession[];
  /** The options in effect, shown at the bottom. */
  settings: readonly string[];
  /** Key help, shown at the bottom if given. */
  keys?: readonly string[];
  /** Index of the selected torrent, if selecting is possible. */
  selected?: number;
  /** Extra lines about the selected torrent, shown below it. */
  details?: readonly string[];
  width: number;
  height: number;
  theme: Theme;
  now?: number;
}

/** How to try again after the in-process command. */
export const AGAIN = 'run the same command again';

/** A session as a row for the renderer, which works on `TorrentSummary`-shaped rows. */
export function sessionRow(session: TorrentSession): TorrentRow {
  const p = session.progress;
  const size = session.torrent?.length;
  const active = session.isActive;
  const downloadSpeed = active && session.status !== 'seeding' ? session.downloadSpeed.speed() : 0;
  const finished = session.status === 'done' || session.status === 'seeding';
  const check = session.check;
  return {
    infoHash: session.torrent?.infoHash.toString('hex') ?? '',
    name: session.name,
    state: session.status,
    ...(size !== undefined && { size }),
    doneBytes: finished && size !== undefined ? size : (p?.downloadedBytes ?? 0),
    ...(check && { checkPercent: Math.floor((check.checkedPieces / Math.max(1, check.totalPieces)) * 100) }),
    downloadSpeed,
    uploadSpeed: active ? session.uploadSpeed.speed() : 0,
    ...(p !== undefined && { peers: p.activePeers }),
    ...(p?.nextAnnounceInMs !== undefined && { nextAnnounceInMs: p.nextAnnounceInMs }),
    ...(session.status === 'downloading' && p && downloadSpeed > 0 && { etaSeconds: (p.totalBytes - p.downloadedBytes) / downloadSpeed }),
    // This run's uploads only: an in-process download knows nothing of earlier runs.
    uploadedBytes: p?.uploadedBytes ?? 0,
    ...(session.error !== undefined && { error: session.error }),
    ...(session.failure !== undefined && { errorCode: session.failure }),
    ...(session.keptPath !== undefined && { keptPath: session.keptPath }),
  };
}

/** The dashboard as lines, none wider than `width`, and at most `height` of them. */
export function renderDashboard(view: DashboardView): string[] {
  const { theme, width } = view;
  const rows = view.sessions.map(sessionRow);
  const options = { theme, width, again: AGAIN, ...(view.now !== undefined && { now: view.now }) };
  const height = Math.max(1, view.height);
  const header = renderHeader(rows, theme, width);
  const footer = [
    '',
    ...wrap(view.settings, ' · ', width).map((line) => theme.dim(line)),
    ...(view.keys ? wrap(view.keys, '  ', width).map((line) => theme.dim(line)) : []),
  ];
  const details = view.details ?? [];
  const room = height - 2 - footer.length; // the header and the blank line below it
  const full = rows.length * 3 + Math.max(0, rows.length - 1) + details.length <= room && width >= 50;
  let body: string[];
  if (full) {
    body = rows.flatMap((row, i) => [
      ...(i > 0 ? [''] : []),
      ...renderFull(row, options, i === view.selected),
      ...(i === view.selected ? details : []),
    ]);
  } else {
    // One line each, and only as many as fit, around the selected one.
    const fits = Math.max(0, room - details.length);
    const shown = Math.min(rows.length, fits);
    const more = rows.length - shown;
    const count = more > 0 ? Math.max(0, shown - 1) : shown;
    const first = Math.min(Math.max(0, (view.selected ?? 0) - Math.floor(count / 2)), rows.length - count);
    body = rows.slice(first, first + count).flatMap((row, j) => [
      renderCompact(row, options, first + j === view.selected),
      ...(first + j === view.selected ? details : []),
    ]);
    if (more > 0 && fits > 0) {
      body.push(theme.dim(`   … and ${rows.length - count} more (make the window taller to see them)`));
    }
  }
  const lines = [header, '', ...body, ...footer];
  return lines.slice(0, height).map((line) => truncate(line, width));
}

/** Joins `items` into as few lines as fit in `width`, each starting with a space. */
function wrap(items: readonly string[], separator: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const item of items) {
    const next = line === '' ? ` ${item}` : `${line}${separator}${item}`;
    if (line !== '' && visibleWidth(next) > width) {
      lines.push(line);
      line = ` ${item}`;
    } else {
      line = next;
    }
  }
  return line === '' ? lines : [...lines, line];
}

function renderHeader(rows: readonly TorrentRow[], theme: Theme, width: number): string {
  const { down, up } = totalSpeeds(rows);
  const right = `${theme.download(`↓ ${formatRate(down)}`)}  ${theme.upload(`↑ ${formatRate(up)}`)} `;
  // The speeds matter more than the counts, which the list shows too.
  return spread([` ${theme.heading('bittorrent-ts')}  ${theme.dim(stateCounts(rows))}`, ` ${theme.heading('bittorrent-ts')}`], right, width);
}

/** Lines about one torrent, for the details view. */
function describeSession(session: TorrentSession, theme: Theme): string[] {
  const row = (label: string, value: string): string => `     ${theme.label(label.padEnd(11))}${value}`;
  const { torrent, progress } = session;
  const lines: string[] = [];
  if (session.outputPath !== undefined) {
    lines.push(row('Saving to', printable(session.outputPath) + (torrent?.isMultiFile ? path.sep : '')));
  }
  if (torrent) {
    const files = torrent.isMultiFile ? ` · ${torrent.files.filter((f) => !f.padding).length} files` : '';
    lines.push(
      row(
        'Size',
        `${formatSize(torrent.length)} in ${torrent.pieceHashes.length} pieces of ${formatBytes(torrent.pieceLength)}` +
          ` · ${progress?.completedPieces ?? 0} done${files}`,
      ),
    );
    lines.push(row('Info hash', torrent.infoHash.toString('hex')));
    if (torrent.isPrivate) {
      lines.push(row('Private', 'yes: peers come only from its trackers'));
    }
  }
  lines.push(row('Source', printable(session.source)));
  const peers = session.trackerPeers === undefined ? '' : ` · trackers gave ${session.trackerPeers} peers at the start`;
  lines.push(row('Running', `${formatDuration(Date.now() - session.startedAt)}${peers}`));
  if (session.lastWarning !== undefined) {
    lines.push(row('Last warning', theme.warning(session.lastWarning)));
  }
  return lines;
}

/**
 * A block of lines at the bottom of the terminal that is drawn again in
 * place. Anything printed with `print` goes above it and stays.
 */
export class LiveRegion {
  /** Visible widths of the lines on screen, to work out how many rows they take after a resize. */
  private drawn: number[] = [];
  private closed = false;

  constructor(
    private readonly write: (text: string) => void,
    private readonly columns: () => number,
  ) {
    write('\x1b[?25l'); // hide the cursor while drawing
  }

  draw(lines: readonly string[]): void {
    if (this.closed) {
      return;
    }
    this.write(this.clear() + lines.join('\n'));
    this.drawn = lines.map(visibleWidth);
  }

  /** Writes `text` (whole lines) above the region. The caller draws the region again after. */
  print(text: string, write: (text: string) => void = this.write): void {
    this.write(this.clear());
    this.drawn = [];
    write(text);
  }

  /** Leaves the last drawing on screen and moves below it. */
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.write(this.drawn.length > 0 ? '\n\x1b[?25h' : '\x1b[?25h');
    }
  }

  /** Moves to where the region starts, and clears from there down. */
  private clear(): string {
    if (this.drawn.length === 0) {
      return '';
    }
    const columns = Math.max(1, this.columns());
    const rows = this.drawn.reduce((sum, w) => sum + Math.max(1, Math.ceil(w / columns)), 0);
    return `\r${rows > 1 ? `\x1b[${rows - 1}A` : ''}\x1b[J`;
  }
}

/** The part of a terminal's input that the dashboard needs. */
export interface KeyInput {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: 'data', listener: (data: string | Buffer) => void): unknown;
  off(event: 'data', listener: (data: string | Buffer) => void): unknown;
}

export interface DashboardKeys {
  input: KeyInput;
  /** q or Ctrl+C: what Ctrl+C does without the dashboard. */
  onQuit(): void;
}

const VERBOSITY_NAMES = ['off', 'summary', 'everything'];

export interface DashboardOptions extends OutputOptions {
  stdout: OutputOptions['stdout'] & { columns?: number; rows?: number; on?(event: 'resize', listener: () => void): unknown; off?(event: 'resize', listener: () => void): unknown };
  settings: readonly string[];
  refreshMs?: number;
  /** Read keys from a terminal. */
  keys?: DashboardKeys;
}

/** A live view of every torrent, drawn in place, with messages above it. */
export class Dashboard implements CliOutput {
  private readonly region: LiveRegion;
  private readonly timer: NodeJS.Timeout;
  private readonly peerFailures: PeerFailureSummary;
  private readonly onResize = (): void => this.redraw();
  private readonly onKey = (data: string | Buffer): void => this.handleKeys(data.toString());
  private selected = 0;
  private showDetails = false;
  private verbose: number;
  /** Whether keys are being read. */
  private interactive: boolean;

  constructor(
    private readonly sessions: readonly TorrentSession[],
    private readonly options: DashboardOptions,
  ) {
    this.region = new LiveRegion((text) => void options.stdout.write(text), () => options.stdout.columns || 80);
    this.peerFailures = new PeerFailureSummary((message) => this.log(undefined, 'info', message));
    this.verbose = options.verbose;
    this.timer = setInterval(() => this.redraw(), options.refreshMs ?? DASHBOARD_REFRESH_MS);
    options.stdout.on?.('resize', this.onResize);
    const input = options.keys?.input;
    this.interactive = input?.isTTY === true && input.setRawMode !== undefined;
    if (this.interactive && input) {
      input.setRawMode?.(true);
      input.setEncoding?.('utf8');
      input.on('data', this.onKey);
      input.resume();
    }
    this.redraw();
  }

  event(session: TorrentSession, event: ClientEvent): void {
    const { theme } = this.options;
    switch (event.type) {
      case 'metadata': {
        const { torrent } = event;
        this.print(
          `${theme.name(session.name)}: ${formatSize(torrent.length)} in ${torrent.pieceHashes.length} pieces, ` +
            `saving to ${printable(event.outputPath)}${torrent.isMultiFile ? path.sep : ''}`,
        );
        break;
      }
      case 'checking':
        if (event.progress.checkedPieces === event.progress.totalPieces) {
          this.print(`${theme.name(session.name)}: resuming, ${event.progress.validPieces} of ${event.progress.totalPieces} pieces already downloaded`);
        }
        break;
      case 'complete': {
        const { result } = event;
        const seconds = Math.max(result.elapsedMs, 1) / 1000;
        this.print(
          `${theme.good('Done:')} saved ${printable(result.outputPath)}${result.isMultiFile ? path.sep : ''} (${formatSize(result.totalBytes)}) ` +
            `in ${formatDuration(result.elapsedMs)}, average ${formatRate((result.totalBytes - result.resumedBytes) / seconds)}` +
            (this.options.seed ? '. Sharing with others until Ctrl+C.' : ''),
        );
        break;
      }
      case 'log':
        this.showLog(session, event.level, event.message);
        break;
      default:
        break;
    }
  }

  finished(session: TorrentSession, interrupted: boolean): void {
    const { errTheme, theme } = this.options;
    if (session.status === 'done') {
      if (this.options.seed) {
        this.print(`${theme.name(session.name)}: uploaded ${formatSize(session.result?.uploadedBytes ?? 0)} in total`);
      }
    } else {
      const what = session.status === 'stopped' ? 'download interrupted' : errorLines(session.failedWith, errTheme, AGAIN);
      let text = `${errTheme.name(session.name)}: ${what}`;
      if (session.keptPath !== undefined) {
        text += `\nThe partial download is kept in ${printable(session.keptPath)}. Run the same command again to continue it.`;
      } else if (interrupted && !this.options.keep) {
        text += '\nThe partial download was removed.';
      }
      this.region.print(`${text}\n`, (t) => void this.options.stderr.write(t));
    }
    this.redraw();
  }

  networkLog(level: LogLevel, message: string): void {
    this.showLog(undefined, level, message);
  }

  /** Log lines appear with `v` or `-v`; single peer failures only at the most detail. */
  private showLog(session: TorrentSession | undefined, level: LogLevel, message: string): void {
    if (level === 'peer-failure' && this.verbose === 1) {
      this.peerFailures.add();
    } else if (this.verbose > 0) {
      this.log(session, level, message);
    }
  }

  notice(text: string): void {
    this.region.print(`${text}\n`, (t) => void this.options.stderr.write(t));
    this.redraw();
  }

  close(): void {
    clearInterval(this.timer);
    this.options.stdout.off?.('resize', this.onResize);
    this.stopReadingKeys();
    this.peerFailures.flush();
    this.showDetails = false;
    this.redraw();
    this.region.close();
  }

  /** The lines the dashboard shows now. */
  render(): string[] {
    const { stdout, theme, settings } = this.options;
    const done = this.sessions.every((session) => !session.isActive);
    const interactive = this.interactive && !done;
    const selected = this.sessions[this.selected];
    return renderDashboard({
      sessions: this.sessions,
      settings,
      ...(interactive && {
        selected: this.selected,
        keys: [
          ...(this.sessions.length > 1 ? ['↑↓ select'] : []),
          `enter ${this.showDetails ? 'hide' : 'show'} details`,
          'x stop',
          `v logging: ${VERBOSITY_NAMES[this.verbose]}`,
          'q quit',
        ],
        ...(this.showDetails && selected && { details: describeSession(selected, theme) }),
      }),
      width: (stdout.columns || 80) - 1, // the last column can make some terminals wrap
      height: Math.max(3, (stdout.rows || 24) - 1),
      theme,
    });
  }

  /** Stops reading keys, and gives the terminal back as it was. */
  stopReadingKeys(): void {
    const input = this.options.keys?.input;
    if (this.interactive && input) {
      this.interactive = false;
      input.off('data', this.onKey);
      input.setRawMode?.(false);
      input.pause();
    }
  }

  private handleKeys(data: string): void {
    // Arrow keys come as escape sequences; anything else is one character.
    for (const key of data.match(/\x1b\[[A-D]|\x1bO[A-D]|[\s\S]/g) ?? []) {
      this.handleKey(key);
    }
    this.redraw();
  }

  private handleKey(key: string): void {
    const last = this.sessions.length - 1;
    const selected = this.sessions[this.selected];
    switch (key) {
      case '\x1b[A':
      case '\x1bOA':
      case 'k':
        this.selected = Math.max(0, this.selected - 1);
        break;
      case '\x1b[B':
      case '\x1bOB':
      case 'j':
        this.selected = Math.min(last, this.selected + 1);
        break;
      case '\r':
      case '\n':
      case 'd':
        this.showDetails = !this.showDetails;
        break;
      case 'x':
        if (selected?.isActive && !selected.controller.signal.aborted) {
          this.print(`Stopping ${this.options.theme.name(selected.name)}...`);
          selected.controller.abort();
        }
        break;
      case 'v':
        this.peerFailures.flush();
        this.verbose = (this.verbose + 1) % VERBOSITY_NAMES.length;
        break;
      case 'q':
      case '\x03': // Ctrl+C, which raw mode delivers as a key
        this.options.keys?.onQuit();
        break;
      default:
        break;
    }
  }

  private redraw(): void {
    this.region.draw(this.render());
  }

  private print(text: string): void {
    this.region.print(`${text}\n`);
    this.redraw();
  }

  private log(session: TorrentSession | undefined, level: LogLevel, message: string): void {
    const { errTheme } = this.options;
    const label = level === 'warning' ? errTheme.warning('warning:') : errTheme.dim('info:');
    const prefix = session && this.sessions.length > 1 ? `${errTheme.name(`[${session.name}]`)} ` : '';
    this.region.print(`${prefix}${label} ${printable(message)}\n`, (t) => void this.options.stderr.write(t));
    this.redraw();
  }
}
