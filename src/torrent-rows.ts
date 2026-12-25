import { formatBytes, formatDuration, formatSpeed, percentText } from './format';
import { displayName, fraction, queueSlots, ratio, stateText } from './list-view';
import { TorrentState, TorrentSummary } from './summary';
import { padEnd, padStart, visibleWidth } from './text-width';
import { printable, Theme } from './theme';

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
  Partial<Pick<TorrentSummary, 'queue'>> & {
  /** Where a stopped download's partial file was kept. */
  keptPath?: string;
};

export interface RowOptions {
  theme: Theme;
  width: number;
  now?: number;
  /** Also show the upload ratio. */
  ratio?: boolean;
}

const RUNNING: ReadonlySet<TorrentState> = new Set(['starting', 'metadata', 'checking', 'downloading', 'seeding']);

/** Whether it's running now, and so has speeds and peers. */
export function isRunning(row: Pick<TorrentRow, 'state'>): boolean {
  return RUNNING.has(row.state);
}

/** One word for the status, for counting. */
export function statusWord(row: Pick<TorrentRow, 'state'>): string {
  switch (row.state) {
    case 'starting':
    case 'metadata':
    case 'checking':
      return 'Starting';
    case 'downloading':
      return 'Downloading';
    case 'seeding':
      return 'Seeding';
    case 'queued':
      return 'Queued';
    case 'done':
      return 'Done';
    case 'paused':
      return 'Paused';
    case 'failed':
      return 'Failed';
    case 'stopped':
      return 'Stopped';
  }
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

function peers(row: TorrentRow): string {
  const n = row.peers;
  // "Waiting for peers" already says there are none.
  return n === undefined || !isRunning(row) || (n === 0 && row.state === 'downloading') ? '' : `${n} peer${n === 1 ? '' : 's'}`;
}

function eta(row: TorrentRow): string {
  return row.state !== 'downloading' || row.etaSeconds === undefined ? '' : `ETA ${formatDuration(row.etaSeconds * 1000)}`;
}

/**
 * The status in a few words, colored, with when the next announce is due
 * while no peer is connected, and what a queued torrent waits for.
 */
function statusText(row: TorrentRow, theme: Theme, now: number, width: number): string {
  const text = stateText(row, theme, now);
  if (row.state === 'queued' && row.queue && width >= 80) {
    return `${text}${theme.dim(` · ${queueSlots(row.queue)}`)}`;
  }
  if (row.state === 'downloading' && row.peers === 0 && row.nextAnnounceInMs !== undefined) {
    return `${text}${theme.warning(` · announce in ${formatDuration(row.nextAnnounceInMs)}`)}`;
  }
  return text;
}

function nameText(row: TorrentRow, theme: Theme): string {
  const name = displayName(row);
  return row.state === 'stopped' || row.state === 'failed' || row.state === 'paused' ? theme.dim(name) : theme.name(name);
}

function keptLine(row: TorrentRow, theme: Theme): string {
  return row.keptPath === undefined ? '' : theme.dim(`   Partial download kept in ${printable(row.keptPath)}`);
}

/** Three lines: name and status, then download, then upload. */
export function renderFull(row: TorrentRow, { theme, width, now = Date.now(), ratio: showRatio }: RowOptions, selected: boolean): string[] {
  const status = [statusText(row, theme, now, width), theme.dim(peers(row))].filter((s) => visibleWidth(s) > 0).join(theme.dim(' · '));
  const nameWidth = Math.max(10, width - visibleWidth(status) - 5);
  const first = ` ${dot(row, theme, selected)} ${padEnd(nameText(row, theme), nameWidth)} ${status}`;
  if (row.state === 'failed') {
    return [first, `   ${theme.error(printable(row.error ?? ''))}`, keptLine(row, theme)];
  }
  if (row.state === 'starting' || row.state === 'metadata') {
    const what = row.state === 'metadata' ? "Asking peers for the torrent's metadata" : 'Reading the torrent';
    return [first, theme.dim(`   ${what}`), ''];
  }
  const running = isRunning(row);
  const downAmount = row.size === undefined ? '' : `${formatBytes(row.doneBytes)} / ${formatBytes(row.size)}`;
  const downFraction = fraction(row) ?? 0;
  const upFraction = uploadFraction(row);
  const downSpeed = running && row.state !== 'seeding' ? formatSpeed(row.downloadSpeed) : '';
  const upSpeed = running ? formatSpeed(row.uploadSpeed) : '';
  const upAmount = formatBytes(row.uploadedBytes);
  const upEnd = showRatio ? `${theme.dim('ratio')} ${ratio(row)}` : '';
  // Both lines share their columns. The bar gives way first, and then the amounts, so that no number is ever cut.
  const amountWidth = Math.max(21, visibleWidth(downAmount), visibleWidth(upAmount));
  const endWidth = Math.max(12, visibleWidth(eta(row)), visibleWidth(upEnd));
  const barRoom = width - 5 - 1 - 6 - 2 - 12 - 2 - endWidth;
  const showAmounts = barRoom - amountWidth - 1 >= MIN_BAR_WIDTH;
  const barWidth = Math.max(MIN_BAR_WIDTH, Math.min(30, showAmounts ? barRoom - amountWidth - 1 : barRoom));
  const amount = (text: string): string => (showAmounts ? `${padEnd(text, amountWidth)} ` : '');
  const down =
    `   ${theme.download('↓')} ${theme.bar(downFraction, barWidth, downFraction >= 1 ? 'good' : 'download')} ` +
    `${padStart(theme.heading(percentText(downFraction)), 6)}  ${amount(downAmount)}${padStart(theme.download(downSpeed), 12)}  ${eta(row)}`;
  const up =
    `   ${theme.upload('↑')} ${theme.bar(upFraction, barWidth, 'upload')} ` +
    `${padStart(theme.heading(uploadPercentText(upFraction)), 6)}  ${amount(upAmount)}${padStart(theme.upload(upSpeed), 12)}  ${upEnd}`;
  return [first, down.trimEnd(), row.state === 'stopped' && row.keptPath !== undefined ? keptLine(row, theme) : up.trimEnd()];
}

/** The status in a word or two, colored, for the one-line layout. */
function shortStatus(row: TorrentRow, theme: Theme, now: number): string {
  if (row.state === 'metadata') return theme.warning('Metadata');
  if (row.state === 'downloading' && row.peers === 0) return theme.warning('Waiting');
  if (row.state === 'failed' && row.retryAt !== undefined) return theme.error('Failed');
  return stateText(row, theme, now);
}

interface Column {
  width: number;
  /** Columns with a lower priority are left out first when the line is too narrow. */
  priority: number;
  /** Only with `RowOptions.ratio`. */
  ratio?: boolean;
  text: (row: TorrentRow, theme: Theme, now: number) => string;
}

const COMPACT_COLUMNS: Column[] = [
  { width: 13, priority: 5, text: shortStatus },
  { width: 8, priority: 6, text: (r, t) => t.download(`↓ ${padStart(percentText(fraction(r) ?? 0), 6)}`) },
  { width: 8, priority: 6, text: (r, t) => t.upload(`↑ ${padStart(uploadPercentText(uploadFraction(r)), 6)}`) },
  { width: 11, priority: 3, text: (r, t) => (isRunning(r) && r.state !== 'seeding' ? t.download(padStart(formatSpeed(r.downloadSpeed), 11)) : '') },
  { width: 11, priority: 2, text: (r, t) => (isRunning(r) ? t.upload(padStart(formatSpeed(r.uploadSpeed), 11)) : '') },
  { width: 9, priority: 1, text: (r, t) => t.dim(peers(r)) },
  { width: 10, priority: 0.5, ratio: true, text: (r, t) => `${t.dim('ratio')} ${ratio(r)}` },
  { width: 9, priority: 0, text: (r) => eta(r) },
];
const MIN_NAME_WIDTH = 12;
const MAX_NAME_WIDTH = 40;

/** One line in columns: name, status, both percentages and speeds, peers, ratio, time left. */
export function renderCompact(row: TorrentRow, { theme, width, now = Date.now(), ratio: showRatio }: RowOptions, selected: boolean): string {
  let columns = COMPACT_COLUMNS.filter((c) => showRatio === true || c.ratio !== true);
  const used = (list: Column[]): number => list.reduce((sum, c) => sum + c.width + 2, 3);
  while (columns.length > 1 && used(columns) + MIN_NAME_WIDTH > width) {
    const lowest = Math.min(...columns.map((c) => c.priority));
    columns = columns.filter((c) => c.priority !== lowest);
  }
  const nameWidth = Math.max(MIN_NAME_WIDTH, Math.min(MAX_NAME_WIDTH, width - used(columns)));
  const cells = columns.map((c) => padEnd(c.text(row, theme, now), c.width));
  const name = displayName(row);
  return ` ${dot(row, theme, selected)} ${padEnd(isRunning(row) || row.state === 'done' ? theme.name(name) : theme.dim(name), nameWidth)}  ${cells.join('  ')}`.trimEnd();
}

/** `2 downloading · 1 done`: how many torrents are in each status. */
export function statusCounts(rows: readonly Pick<TorrentRow, 'state'>[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const word = statusWord(row);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].map(([word, n]) => `${n} ${word.toLowerCase()}`).join(' · ');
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
