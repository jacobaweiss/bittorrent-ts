import { formatRate, formatSize, wholePercent } from './format';
import { displayName, fraction } from './list-view';
import { TorrentState, TorrentSummary } from './summary';
import { padEnd, padStart, truncate, visibleWidth } from './text-width';
import { printable, Theme } from './theme';
import { needsAttention, problemWords, stateWords, timeLeft } from './wording';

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

/** One character for what it's doing, so that states differ without color too (Story 52). */
export function stateSymbol(row: TorrentRow, theme: Theme): string {
  const { symbols } = theme;
  switch (row.state) {
    case 'downloading':
      return row.peers === 0 ? theme.warning(symbols.waiting) : theme.download(symbols.downloading);
    case 'done':
    case 'seeding':
      return theme.good(symbols.finished);
    case 'paused':
    case 'stopped':
      return theme.dim(symbols.paused);
    case 'failed':
      return needsAttention(row) ? theme.error(symbols.attention) : theme.warning(symbols.waiting);
    case 'queued':
      return row.queue?.kind === 'seed' ? theme.good(symbols.finished) : theme.warning(symbols.waiting);
    default:
      return theme.warning(symbols.waiting);
  }
}

/** What a row says about its torrent, before it's laid out. */
interface Said {
  /** Most important first; the last ones go when there's no room. */
  parts: string[];
  /** How far along it is, unless that goes without saying. */
  done?: number;
  /** Whether it's worth a bar: only while downloading. */
  bar?: boolean;
  /** What the user should do, on a line of its own. */
  todo?: string;
}

function say(row: TorrentRow, now: number, again: string): Said {
  const done = fraction(row);
  const progress = done === undefined || done === 0 ? {} : { done };
  switch (row.state) {
    case 'downloading': {
      const words = row.peers !== 0 && row.etaSeconds !== undefined ? timeLeft(row.etaSeconds) : stateWords(row, now);
      return { parts: [words, ...(row.downloadSpeed > 0 ? [formatRate(row.downloadSpeed)] : [])], ...(done !== undefined && { done, bar: true }) };
    }
    case 'queued':
      return { parts: [stateWords(row, now)], ...(row.queue?.kind !== 'seed' && progress) };
    case 'paused':
      return { parts: ['Paused'], ...progress };
    case 'stopped':
      return { parts: ['Stopped', ...(row.keptPath === undefined ? [] : [`partial download kept in ${printable(row.keptPath)}`])], ...progress };
    case 'done':
      return { parts: ['Finished', ...(row.size === undefined ? [] : [formatSize(row.size)])] };
    case 'failed': {
      const { what, todo } = problemWords(row, again);
      if (!needsAttention(row)) return { parts: [`${printable(what).replace(/[^.!?]$/, '$&.')} ${stateWords(row, now)}.`] };
      return { parts: [printable(what)], ...(todo !== undefined && { todo }) };
    }
    default:
      return { parts: [stateWords(row, now)] };
  }
}

/** As many of `parts` as fit in `width`, but at least the first. */
function fitParts(parts: readonly string[], width: number): string {
  let text = parts[0] ?? '';
  for (const part of parts.slice(1)) {
    if (visibleWidth(text) + 3 + visibleWidth(part) > width) break;
    text += ` · ${part}`;
  }
  return text;
}

function lead(row: TorrentRow, theme: Theme, selected: boolean): string {
  return ` ${selected ? theme.heading(theme.download(theme.symbols.selected)) : ' '} ${stateSymbol(row, theme)} `;
}

function nameText(row: TorrentRow, theme: Theme): string {
  const name = displayName(row);
  return row.state === 'stopped' || row.state === 'paused' ? theme.dim(name) : theme.name(name);
}

/** The words' color: only what needs the user stands out. */
function wordColor(row: TorrentRow, theme: Theme): (text: string) => string {
  if (needsAttention(row)) return theme.error;
  return row.state === 'paused' || row.state === 'stopped' ? theme.dim : (text) => text;
}

const INDENT = '     ';
const MIN_BAR_WIDTH = 10;
const MAX_BAR_WIDTH = 30;

/**
 * Two lines: the name, then a bar with the time left, or a sentence. A
 * torrent that needs the user has a third, saying what to do. Uploading shows
 * beside the name, only while it happens.
 */
export function renderFull(row: TorrentRow, { theme, width, now = Date.now(), again = 'press p' }: RowOptions, selected: boolean): string[] {
  const { parts, done, bar, todo } = say(row, now, again);
  const sharing = isRunning(row) && row.uploadSpeed > 0 ? theme.dim(`sharing ${formatRate(row.uploadSpeed)}`) : '';
  const nameWidth = Math.max(10, width - INDENT.length - (sharing === '' ? 0 : visibleWidth(sharing) + 3));
  const first = `${lead(row, theme, selected)}${sharing === '' ? truncate(nameText(row, theme), nameWidth) : `${padEnd(nameText(row, theme), nameWidth)}  ${sharing}`}`;
  let second: string;
  if (bar && done !== undefined) {
    const barWidth = Math.max(MIN_BAR_WIDTH, Math.min(MAX_BAR_WIDTH, width - INDENT.length - 9 - visibleWidth(parts[0] ?? '')));
    second = `${theme.bar(done, barWidth, 'download')}  ${theme.heading(padStart(wholePercent(done), 4))}   ${fitParts(parts, width - INDENT.length - barWidth - 9)}`;
  } else {
    const [state = '', ...rest] = parts;
    second = wordColor(row, theme)(fitParts([state, ...(done !== undefined ? [`${wholePercent(done)} done`] : []), ...rest], width - INDENT.length));
  }
  return [first, INDENT + second, ...(todo === undefined ? [] : [INDENT + todo])];
}

const MIN_NAME_WIDTH = 12;
const MAX_NAME_WIDTH = 50;
/** Room for the longest usual words: "Looking for people to download from". */
const WORDS_WIDTH = 35;

/** One line: name, how far, and the same words. A problem in short, so that it fits. */
export function renderCompact(row: TorrentRow, { theme, width, now = Date.now(), again = 'press p' }: RowOptions, selected: boolean): string {
  const { parts, done } = say(row, now, again);
  const words = row.state !== 'failed' ? parts : [needsAttention(row) ? printable(problemWords(row, again).short) : stateWords(row, now)];
  const room = Math.max(0, width - INDENT.length - 8); // the percentage, and 2 spaces on both sides
  const nameWidth = Math.max(MIN_NAME_WIDTH, Math.min(MAX_NAME_WIDTH, room - WORDS_WIDTH));
  const percent = padStart(done === undefined ? '' : wholePercent(done), 4);
  return `${lead(row, theme, selected)}${padEnd(nameText(row, theme), nameWidth)}  ${percent}  ${wordColor(row, theme)(fitParts(words, room - nameWidth))}`;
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
