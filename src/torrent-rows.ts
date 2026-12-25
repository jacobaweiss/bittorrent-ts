import { formatRate, formatSize, percentText } from './format';
import { displayName, fraction, stateColor, stateText } from './list-view';
import { TorrentState, TorrentSummary } from './summary';
import { padEnd, padStart, visibleWidth } from './text-width';
import { printable, Theme } from './theme';
import { people, problemWords, shortStateWords, timeLeft } from './wording';

/**
 * The torrent rows of both dashboards: the in-process one of a download
 * command (Stories 33–34) and `bittorrent-ts dashboard` (Story 41). They draw
 * the same thing, from a `TorrentSummary` or something shaped like one.
 */
export type TorrentRow = Pick<
  TorrentSummary,
  | 'infoHash'
  | 'name'
  | 'state'
  | 'size'
  | 'doneBytes'
  | 'checkPercent'
  | 'downloadSpeed'
  | 'uploadSpeed'
  | 'peers'
  | 'nextAnnounceInMs'
  | 'etaSeconds'
  | 'uploadedBytes'
  | 'error'
  | 'retryAt'
> &
  Partial<Pick<TorrentSummary, 'queue' | 'errorCode' | 'missingFiles'>> & {
  /** Where a stopped download's partial file was kept. */
  keptPath?: string;
};

export interface RowOptions {
  theme: Theme;
  width: number;
  now?: number;
  /** How to try a failed one again from here. Default: `press p`. */
  again?: string;
}

const RUNNING: ReadonlySet<TorrentState> = new Set(['starting', 'metadata', 'checking', 'downloading', 'seeding']);

/** Whether it's running now, and so has speeds and peers. */
export function isRunning(row: Pick<TorrentRow, 'state'>): boolean {
  return RUNNING.has(row.state);
}

/** Uploaded bytes as a fraction of the size. Can pass 1. */
function uploadFraction(row: TorrentRow): number {
  return row.size === undefined || row.size === 0 ? 0 : row.uploadedBytes / row.size;
}

/** Like `percentText`, but uploads can pass 100%. */
function uploadPercentText(f: number): string {
  return `${(Math.floor(f * 1000) / 10).toFixed(1)}%`;
}

const STATUS_DOT = '●';
const MIN_BAR_WIDTH = 10;

function dot(row: TorrentRow, theme: Theme, selected: boolean): string {
  if (selected) return theme.heading(theme.download('❯'));
  const color =
    row.state === 'failed'
      ? theme.error
      : row.state === 'done' || row.state === 'seeding'
        ? theme.good
        : row.state === 'downloading'
          ? theme.download
          : row.state === 'paused' || row.state === 'queued'
            ? theme.dim
            : theme.warning;
  return color(STATUS_DOT);
}

function eta(row: TorrentRow): string {
  return row.state !== 'downloading' || row.etaSeconds === undefined ? '' : timeLeft(row.etaSeconds);
}

/** The state in a few words, colored, and how many peers a download has. */
function statusText(row: TorrentRow, theme: Theme, now: number): string {
  const connected = row.state === 'downloading' && row.peers ? theme.dim(` · connected to ${people(row.peers)}`) : '';
  return stateText(row, theme, now) + connected;
}

function nameText(row: TorrentRow, theme: Theme): string {
  const name = displayName(row);
  return row.state === 'stopped' || row.state === 'failed' || row.state === 'paused' ? theme.dim(name) : theme.name(name);
}

function keptLine(row: TorrentRow, theme: Theme): string {
  return row.keptPath === undefined ? '' : theme.dim(`   Partial download kept in ${printable(row.keptPath)}`);
}

/** Three lines: name and status, then download, then upload. */
export function renderFull(row: TorrentRow, { theme, width, now = Date.now(), again = 'press p' }: RowOptions, selected: boolean): string[] {
  const status = statusText(row, theme, now);
  const nameWidth = Math.max(10, width - visibleWidth(status) - 5);
  const first = ` ${dot(row, theme, selected)} ${padEnd(nameText(row, theme), nameWidth)} ${status}`;
  if (row.state === 'failed') {
    const { what, todo } = problemWords(row, again);
    return [first, `   ${theme.error(printable(what))}`, todo === undefined ? keptLine(row, theme) : `   ${todo}`];
  }
  if (row.state === 'starting' || row.state === 'metadata') {
    const what = row.state === 'metadata' ? 'Asking others for its name and files' : 'Reading the torrent';
    return [first, theme.dim(`   ${what}`), ''];
  }
  const running = isRunning(row);
  const downAmount = row.size === undefined ? '' : `${formatSize(row.doneBytes)} / ${formatSize(row.size)}`;
  const downFraction = fraction(row) ?? 0;
  const upFraction = uploadFraction(row);
  const downSpeed = running && row.state !== 'seeding' ? formatRate(row.downloadSpeed) : '';
  const upSpeed = running ? formatRate(row.uploadSpeed) : '';
  const upAmount = formatSize(row.uploadedBytes);
  // Both lines share their columns. The bar gives way first, and then the amounts, so that no number is ever cut.
  const amountWidth = Math.max(19, visibleWidth(downAmount), visibleWidth(upAmount));
  const endWidth = Math.max(21, visibleWidth(eta(row)));
  const barRoom = width - 5 - 1 - 6 - 2 - 10 - 2 - endWidth;
  const showAmounts = barRoom - amountWidth - 1 >= MIN_BAR_WIDTH;
  const barWidth = Math.max(MIN_BAR_WIDTH, Math.min(30, showAmounts ? barRoom - amountWidth - 1 : barRoom));
  const amount = (text: string): string => (showAmounts ? `${padEnd(text, amountWidth)} ` : '');
  const down =
    `   ${theme.download('↓')} ${theme.bar(downFraction, barWidth, downFraction >= 1 ? 'good' : 'download')} ` +
    `${padStart(theme.heading(percentText(downFraction)), 6)}  ${amount(downAmount)}${padStart(theme.download(downSpeed), 10)}  ${eta(row)}`;
  const up =
    `   ${theme.upload('↑')} ${theme.bar(upFraction, barWidth, 'upload')} ` +
    `${padStart(theme.heading(uploadPercentText(upFraction)), 6)}  ${amount(upAmount)}${padStart(theme.upload(upSpeed), 10)}`;
  return [first, down.trimEnd(), row.state === 'stopped' && row.keptPath !== undefined ? keptLine(row, theme) : up.trimEnd()];
}

interface Column {
  width: number;
  /** Columns with a lower priority are left out first when the line is too narrow. */
  priority: number;
  text: (row: TorrentRow, theme: Theme) => string;
}

const COMPACT_COLUMNS: Column[] = [
  { width: 13, priority: 5, text: (r, t) => stateColor(r, t)(shortStateWords(r)) },
  { width: 8, priority: 6, text: (r, t) => t.download(`↓ ${padStart(percentText(fraction(r) ?? 0), 6)}`) },
  { width: 8, priority: 6, text: (r, t) => t.upload(`↑ ${padStart(uploadPercentText(uploadFraction(r)), 6)}`) },
  { width: 10, priority: 3, text: (r, t) => (isRunning(r) && r.state !== 'seeding' ? t.download(padStart(formatRate(r.downloadSpeed), 10)) : '') },
  { width: 10, priority: 2, text: (r, t) => (isRunning(r) ? t.upload(padStart(formatRate(r.uploadSpeed), 10)) : '') },
  { width: 21, priority: 1, text: (r) => eta(r) },
  { width: 11, priority: 0, text: (r, t) => (isRunning(r) && r.peers ? t.dim(people(r.peers)) : '') },
];
const MIN_NAME_WIDTH = 12;
const MAX_NAME_WIDTH = 40;

/** One line in columns: name, status, both percentages and speeds, time left, peers. */
export function renderCompact(row: TorrentRow, { theme, width }: RowOptions, selected: boolean): string {
  let columns = COMPACT_COLUMNS;
  const used = (list: Column[]): number => list.reduce((sum, c) => sum + c.width + 2, 3);
  while (columns.length > 1 && used(columns) + MIN_NAME_WIDTH > width) {
    const lowest = Math.min(...columns.map((c) => c.priority));
    columns = columns.filter((c) => c.priority !== lowest);
  }
  const nameWidth = Math.max(MIN_NAME_WIDTH, Math.min(MAX_NAME_WIDTH, width - used(columns)));
  const cells = columns.map((c) => padEnd(c.text(row, theme), c.width));
  const name = displayName(row);
  return ` ${dot(row, theme, selected)} ${padEnd(isRunning(row) || row.state === 'done' ? theme.name(name) : theme.dim(name), nameWidth)}  ${cells.join('  ')}`.trimEnd();
}

/** The total speeds of the running torrents. */
export function totalSpeeds(rows: readonly TorrentRow[]): { down: number; up: number } {
  let down = 0;
  let up = 0;
  for (const row of rows) {
    if (!isRunning(row)) continue;
    if (row.state !== 'seeding') down += row.downloadSpeed;
    up += row.uploadSpeed;
  }
  return { down, up };
}

/**
 * A line with `right` against the right edge, and the first of `lefts` (most
 * to least complete) that leaves room for it.
 */
export function spread(lefts: readonly string[], right: string, width: number): string {
  for (const left of lefts) {
    const gap = width - visibleWidth(left) - visibleWidth(right);
    if (gap >= 2) return left + ' '.repeat(gap) + right;
  }
  return lefts[0] ?? '';
}
