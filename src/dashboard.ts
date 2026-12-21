import * as path from 'path';
import { ClientEvent } from './client';
import { formatBytes, formatDuration, formatSpeed } from './format';
import { CliOutput, OutputOptions, PeerFailureSummary } from './line-output';
import { LogLevel } from './log';
import { TorrentSession } from './session';
import { printable, Theme } from './theme';
import { padEnd, padStart, truncate, visibleWidth } from './text-width';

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

const STATUS_DOT = '●';

/** The dashboard as lines, none wider than `width`, and at most `height` of them. */
export function renderDashboard(view: DashboardView): string[] {
  const { sessions, theme, width } = view;
  const height = Math.max(1, view.height);
  const header = renderHeader(view);
  const footer = [
    '',
    ...wrap(view.settings, ' · ', width).map((line) => theme.dim(line)),
    ...(view.keys ? wrap(view.keys, '  ', width).map((line) => theme.dim(line)) : []),
  ];
  const details = view.details ?? [];
  const room = height - 2 - footer.length; // the header and the blank line below it
  const full = sessions.length * 3 + Math.max(0, sessions.length - 1) + details.length <= room && width >= 50;
  let body: string[];
  if (full) {
    body = sessions.flatMap((session, i) => [
      ...(i > 0 ? [''] : []),
      ...renderFull(session, view, i === view.selected),
      ...(i === view.selected ? details : []),
    ]);
  } else {
    // One line each, and only as many as fit, around the selected one.
    const fits = Math.max(0, room - details.length);
    const shown = Math.min(sessions.length, fits);
    const more = sessions.length - shown;
    const rows = more > 0 ? Math.max(0, shown - 1) : shown;
    const first = Math.min(Math.max(0, (view.selected ?? 0) - Math.floor(rows / 2)), sessions.length - rows);
    body = sessions.slice(first, first + rows).flatMap((session, j) => [
      renderCompact(session, view, first + j === view.selected),
      ...(first + j === view.selected ? details : []),
    ]);
    if (more > 0 && fits > 0) {
      body.push(theme.dim(`   … and ${sessions.length - rows} more (make the window taller to see them)`));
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

function renderHeader({ sessions, theme, width }: DashboardView): string {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const label = statusWord(session);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const summary = [...counts].map(([label, n]) => `${n} ${label.toLowerCase()}`).join(' · ');
  const active = sessions.filter((s) => s.isActive);
  const down = active.reduce((sum, s) => sum + (s.status === 'seeding' ? 0 : s.downloadSpeed.speed()), 0);
  const up = active.reduce((sum, s) => sum + s.uploadSpeed.speed(), 0);
  const title = ` ${theme.heading('bittorrent-ts')}`;
  const right = `${theme.download(`↓ ${formatSpeed(down)}`)}  ${theme.upload(`↑ ${formatSpeed(up)}`)} `;
  // The speeds matter more than the counts, which the list shows too.
  for (const left of [`${title}  ${theme.dim(summary)}`, title]) {
    const gap = width - visibleWidth(left) - visibleWidth(right);
    if (gap >= 2) {
      return left + ' '.repeat(gap) + right;
    }
  }
  return `${title}  ${theme.dim(summary)}`;
}

/** One word for the status, for counting. */
function statusWord(session: TorrentSession): string {
  switch (session.status) {
    case 'starting':
    case 'metadata':
    case 'checking':
      return 'Starting';
    case 'downloading':
      return 'Downloading';
    case 'seeding':
      return 'Seeding';
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'stopped':
      return 'Stopped';
  }
}

/** The status in a few words, colored. */
function statusText(session: TorrentSession, theme: Theme): string {
  const { progress } = session;
  switch (session.status) {
    case 'starting':
      return theme.dim('Starting');
    case 'metadata':
      return theme.warning('Fetching metadata');
    case 'checking': {
      const check = session.check;
      const percent = check ? Math.floor((check.checkedPieces / check.totalPieces) * 100) : 0;
      return theme.warning(`Checking ${percent}%`);
    }
    case 'downloading':
      if (progress && progress.activePeers === 0) {
        const next = progress.nextAnnounceInMs;
        return theme.warning(next === undefined ? 'Looking for peers' : `Waiting for peers · announce in ${formatDuration(next)}`);
      }
      return theme.download('Downloading');
    case 'seeding':
      return theme.good('Seeding');
    case 'done':
      return theme.good('Done');
    case 'failed':
      return theme.error('Failed');
    case 'stopped':
      return theme.warning('Stopped');
  }
}

function dot(session: TorrentSession, theme: Theme, selected: boolean): string {
  const color =
    session.status === 'failed'
      ? theme.error
      : session.status === 'done' || session.status === 'seeding'
        ? theme.good
        : session.status === 'downloading'
          ? theme.download
          : theme.warning;
  return selected ? theme.heading(theme.download('❯')) : color(STATUS_DOT);
}

function peers(session: TorrentSession): string {
  const n = session.progress?.activePeers;
  return n === undefined || !session.isActive ? '' : `${n} peer${n === 1 ? '' : 's'}`;
}

function eta(session: TorrentSession): string {
  const p = session.progress;
  const speed = session.downloadSpeed.speed();
  if (session.status !== 'downloading' || !p || speed <= 0) {
    return '';
  }
  return `ETA ${formatDuration(((p.totalBytes - p.downloadedBytes) / speed) * 1000)}`;
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** Three lines: name and status, then download, then upload. */
function renderFull(session: TorrentSession, { theme, width }: DashboardView, selected: boolean): string[] {
  const status = [statusText(session, theme), theme.dim(peers(session))].filter((s) => visibleWidth(s) > 0).join(theme.dim(' · '));
  const nameWidth = Math.max(10, width - visibleWidth(status) - 5);
  const nameText = session.status === 'stopped' || session.status === 'failed' ? theme.dim(session.name) : theme.name(session.name);
  const first = ` ${dot(session, theme, selected)} ${padEnd(nameText, nameWidth)} ${status}`;
  if (session.status === 'failed') {
    return [first, `   ${theme.error(printable(session.error ?? ''))}`, keptLine(session, theme)];
  }
  if (session.status === 'starting' || session.status === 'metadata') {
    const what = session.status === 'metadata' ? "Asking peers for the torrent's metadata" : 'Reading the torrent';
    return [first, theme.dim(`   ${what}`), ''];
  }
  const barWidth = Math.max(10, Math.min(30, width - 58));
  const p = session.progress;
  const total = session.torrent?.length;
  const downAmount = total === undefined ? '' : `${formatBytes(p?.downloadedBytes ?? 0)} / ${formatBytes(total)}`;
  const downFraction = session.downloadFraction;
  const upFraction = session.uploadFraction;
  const active = session.isActive;
  const downSpeed = active && session.status !== 'seeding' ? formatSpeed(session.downloadSpeed.speed()) : '';
  const upSpeed = active ? formatSpeed(session.uploadSpeed.speed()) : '';
  const down =
    `   ${theme.download('↓')} ${theme.bar(downFraction, barWidth, downFraction >= 1 ? 'good' : 'download')} ` +
    `${padStart(theme.heading(percent(downFraction)), 6)}  ${padEnd(downAmount, 21)} ${padStart(theme.download(downSpeed), 12)}  ${eta(session)}`;
  const up =
    `   ${theme.upload('↑')} ${theme.bar(upFraction, barWidth, 'upload')} ` +
    `${padStart(theme.heading(percent(upFraction)), 6)}  ${padEnd(formatBytes(p?.uploadedBytes ?? 0), 21)} ${padStart(theme.upload(upSpeed), 12)}`;
  return [first, down.trimEnd(), session.status === 'stopped' ? keptLine(session, theme) : up.trimEnd()];
}

function keptLine(session: TorrentSession, theme: Theme): string {
  return session.keptPath === undefined ? '' : theme.dim(`   Partial download kept in ${printable(session.keptPath)}`);
}

/** The status in one short word or two, colored, for the one-line layout. */
function shortStatus(session: TorrentSession, theme: Theme): string {
  if (session.status === 'metadata') return theme.warning('Metadata');
  if (session.status === 'downloading' && session.progress?.activePeers === 0) return theme.warning('Waiting');
  return statusText(session, theme);
}

interface Column {
  width: number;
  /** Columns with a lower priority are left out first when the line is too narrow. */
  priority: number;
  text: (session: TorrentSession, theme: Theme) => string;
}

const COMPACT_COLUMNS: Column[] = [
  { width: 12, priority: 5, text: shortStatus },
  { width: 8, priority: 6, text: (s, t) => t.download(`↓ ${padStart(percent(s.downloadFraction), 6)}`) },
  { width: 8, priority: 6, text: (s, t) => t.upload(`↑ ${padStart(percent(s.uploadFraction), 6)}`) },
  {
    width: 11,
    priority: 3,
    text: (s, t) => (s.isActive && s.status !== 'seeding' ? t.download(padStart(formatSpeed(s.downloadSpeed.speed()), 11)) : ''),
  },
  { width: 11, priority: 2, text: (s, t) => (s.isActive ? t.upload(padStart(formatSpeed(s.uploadSpeed.speed()), 11)) : '') },
  { width: 9, priority: 1, text: (s, t) => t.dim(peers(s)) },
  { width: 9, priority: 0, text: (s) => eta(s) },
];
const MIN_NAME_WIDTH = 12;
const MAX_NAME_WIDTH = 40;

/** One line in columns: name, status, both percentages and speeds, peers, time left. */
function renderCompact(session: TorrentSession, { theme, width }: DashboardView, selected: boolean): string {
  let columns = COMPACT_COLUMNS;
  const used = (list: Column[]): number => list.reduce((sum, c) => sum + c.width + 2, 3);
  while (columns.length > 1 && used(columns) + MIN_NAME_WIDTH > width) {
    const lowest = Math.min(...columns.map((c) => c.priority));
    columns = columns.filter((c) => c.priority !== lowest);
  }
  const nameWidth = Math.max(MIN_NAME_WIDTH, Math.min(MAX_NAME_WIDTH, width - used(columns)));
  const cells = columns.map((c) => padEnd(c.text(session, theme), c.width));
  return ` ${dot(session, theme, selected)} ${padEnd(theme.name(session.name), nameWidth)}  ${cells.join('  ')}`.trimEnd();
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
        `${formatBytes(torrent.length)} in ${torrent.pieceHashes.length} pieces of ${formatBytes(torrent.pieceLength)}` +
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
          `${theme.name(session.name)}: ${formatBytes(torrent.length)} in ${torrent.pieceHashes.length} pieces, ` +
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
          `${theme.good('Done:')} saved ${printable(result.outputPath)}${result.isMultiFile ? path.sep : ''} (${formatBytes(result.totalBytes)}) ` +
            `in ${formatDuration(result.elapsedMs)}, average ${formatSpeed((result.totalBytes - result.resumedBytes) / seconds)}` +
            (this.options.seed ? '. Seeding until Ctrl+C.' : ''),
        );
        break;
      }
      case 'log':
        if (event.level === 'peer-failure' && this.verbose === 1) {
          this.peerFailures.add();
        } else if (this.verbose > 0) {
          this.log(session, event.level, event.message);
        }
        break;
      default:
        break;
    }
  }

  finished(session: TorrentSession, interrupted: boolean): void {
    const { errTheme, theme } = this.options;
    if (session.status === 'done') {
      if (this.options.seed) {
        this.print(`${theme.name(session.name)}: uploaded ${formatBytes(session.result?.uploadedBytes ?? 0)} in total`);
      }
    } else {
      const what = session.status === 'stopped' ? 'download interrupted' : `${errTheme.error('Error:')} ${session.error}`;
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
