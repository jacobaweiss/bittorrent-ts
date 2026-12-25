import * as os from 'os';
import * as path from 'path';
import { formatBytes, formatDuration, formatRate, formatSize, percentText } from './format';
import { QueueInfo, TorrentDetail, TorrentSummary } from './summary';
import { padEnd, padStart, truncate } from './text-width';
import { printable, Theme } from './theme';
import { people, placeInLine, problemRows, problemWords, roughTime, shortStateWords, stateCounts, StateOf, stateWords, timeLeft } from './wording';

export interface ViewOptions {
  theme: Theme;
  /** Terminal width. */
  width: number;
  now?: number;
  /** Shown as `~` in paths. */
  homedir?: string;
  /** The daemon's `config.json`, where the queue's limits are set. */
  configPath?: string;
}

/** A path to show: cleaned, with the home directory as `~`. */
export function displayPath(p: string, homedir = os.homedir()): string {
  const clean = printable(p);
  return homedir !== '' && (clean === homedir || clean.startsWith(homedir + path.sep)) ? `~${clean.slice(homedir.length)}` : clean;
}

/** A torrent's name to show. A magnet link may have none until its details arrive. */
export function displayName(t: { name: string; infoHash: string }): string {
  return printable(t.name) || 'New download';
}

/** `#3 ubuntu.iso`, for messages about one torrent. */
export function torrentLabel(t: { number: number; name: string; infoHash: string }, theme: Theme): string {
  return `${theme.dim(`#${t.number}`)} ${theme.name(displayName(t))}`;
}

export function fraction(t: Pick<TorrentSummary, 'size' | 'state' | 'doneBytes'>): number | undefined {
  if (t.size === undefined) return t.state === 'done' ? 1 : undefined;
  return t.size === 0 ? 1 : Math.min(1, t.doneBytes / t.size);
}

export function percent(t: TorrentSummary): string {
  const f = fraction(t);
  return f === undefined ? '-' : percentText(f);
}

export function ratio(t: Pick<TorrentSummary, 'size' | 'uploadedBytes'>): string {
  return t.size === undefined || t.size === 0 ? '-' : (t.uploadedBytes / t.size).toFixed(2);
}

/** The color of a state. */
export function stateColor(t: StateOf, theme: Theme): (text: string) => string {
  switch (t.state) {
    case 'starting':
    case 'paused':
      return theme.dim;
    case 'queued':
      return t.queue?.kind === 'seed' ? theme.good : theme.dim;
    case 'downloading':
      return t.peers === 0 ? theme.warning : theme.download;
    case 'seeding':
    case 'done':
      return theme.good;
    case 'failed':
      return theme.error;
    default:
      return theme.warning;
  }
}

/** What the torrent is doing, in a few words, colored. */
export function stateText(t: StateOf, theme: Theme, now = Date.now()): string {
  return stateColor(t, theme)(stateWords(t, now));
}

/** `3 downloading, limit 3`: what a queued torrent waits for. */
export function queueSlots(queue: QueueInfo): string {
  return `${queue.active} ${queue.kind === 'download' ? 'downloading' : 'sharing'}, limit ${queue.limit}`;
}

/** The `config.json` setting that limits a kind of slot. */
export function queueSetting(kind: QueueInfo['kind']): string {
  return kind === 'download' ? 'maxActiveDownloads' : 'maxActiveSeeds';
}

/** Where to change a limit, as a sentence. */
function changeLimit(kind: QueueInfo['kind'], configPath: string | undefined, homedir: string | undefined): string {
  const where = configPath !== undefined ? displayPath(configPath, homedir) : 'config.json in the state directory';
  return `To run more at once, set "${queueSetting(kind)}" in ${where}.`;
}

/**
 * Under `list`: why some torrents wait, and how to let more run. One line for
 * each kind of slot torrents wait for.
 */
export function queueNotes(torrents: readonly TorrentSummary[], { theme, configPath, homedir }: Pick<ViewOptions, 'theme' | 'configPath' | 'homedir'>): string[] {
  const lines: string[] = [];
  for (const kind of ['download', 'seed'] as const) {
    const queued = torrents.filter((t) => t.state === 'queued' && t.queue?.kind === kind);
    const first = queued[0]?.queue;
    if (!first) continue;
    const n = queued.length;
    const what = `waiting ${n === 1 ? 'its' : 'their'} turn to ${kind === 'download' ? 'download' : 'share'}`;
    lines.push(`${n} ${what} (${queueSlots(first)}). ${theme.dim(changeLimit(kind, configPath, homedir))}`);
  }
  return lines;
}

function eta(t: TorrentSummary): string {
  return t.etaSeconds === undefined ? '' : roughTime(t.etaSeconds);
}

interface Column {
  header: string;
  width: number;
  /** Lower ones are left out first when the terminal is narrow. */
  priority: number;
  right?: boolean;
  /** Left out when no torrent has anything in it. */
  optional?: boolean;
  text(t: TorrentSummary): string;
}

const MIN_NAME = 16;

/**
 * `list` in a terminal: a table with the name last, so that it can use what
 * room is left. Failed torrents get their error on the line below.
 */
export function renderList(torrents: readonly TorrentSummary[], { theme, width }: ViewOptions): string[] {
  const numberWidth = Math.max(1, ...torrents.map((t) => String(t.number).length));
  const statusWidth = Math.max(6, ...torrents.map((t) => shortStateWords(t).length));
  const all: Column[] = [
    { header: '#', width: numberWidth, priority: 9, right: true, text: (t) => theme.dim(String(t.number)) },
    { header: 'Done', width: 6, priority: 8, right: true, text: (t) => (fraction(t) === 1 ? theme.good(percent(t)) : percent(t)) },
    { header: 'Status', width: statusWidth, priority: 7, text: (t) => stateColor(t, theme)(shortStateWords(t)) },
    { header: 'Size', width: 9, priority: 4, right: true, text: (t) => (t.size === undefined ? '-' : formatSize(t.size)) },
    { header: '↓', width: 10, priority: 3, right: true, optional: true, text: (t) => (t.downloadSpeed > 0 ? theme.download(formatRate(t.downloadSpeed)) : '') },
    { header: '↑', width: 10, priority: 2, right: true, optional: true, text: (t) => (t.uploadSpeed > 0 ? theme.upload(formatRate(t.uploadSpeed)) : '') },
    { header: 'Time left', width: 14, priority: 1, right: true, optional: true, text: eta },
    { header: 'Shared', width: 6, priority: 0, right: true, text: (t) => (t.uploadedBytes > 0 && t.size ? `${Math.floor((t.uploadedBytes / t.size) * 100)}%` : '-') },
  ];
  // Columns with nothing in them only take room.
  let columns = all.filter((c) => !c.optional || torrents.some((t) => c.text(t) !== ''));
  const used = (list: Column[]): number => list.reduce((sum, c) => sum + c.width + 2, 0);
  while (columns.length > 1 && used(columns) + MIN_NAME > width) {
    const lowest = Math.min(...columns.map((c) => c.priority));
    columns = columns.filter((c) => c.priority !== lowest);
  }
  const cell = (c: Column, text: string): string => (c.right ? padStart(text, c.width) : padEnd(text, c.width));
  const header = [...columns.map((c) => cell(c, c.header)), 'Name'].join('  ');
  const lines = [theme.dim(header)];
  const indent = ' '.repeat(numberWidth + 2);
  for (const t of torrents) {
    const row = [...columns.map((c) => cell(c, c.text(t))), theme.name(displayName(t))].join('  ');
    lines.push(row);
    if (t.state === 'failed') {
      const { what, todo } = problemWords(t, `run bittorrent-ts resume ${t.number}`);
      lines.push(theme.error(`${indent}${printable(what)}`));
      if (todo !== undefined) lines.push(theme.dim(`${indent}${todo}`));
    }
  }
  return lines.map((line) => truncate(line, width));
}

/** `list` in a pipe: tab-separated, no header, nothing rounded. */
export function plainList(torrents: readonly TorrentSummary[]): string[] {
  return torrents.map((t) =>
    [t.number, t.infoHash, t.state, t.doneBytes, t.size ?? '', Math.round(t.downloadSpeed), Math.round(t.uploadSpeed), printable(t.name) || t.infoHash.slice(0, 8)].join('\t'),
  );
}

/** Totals for the line under the list. */
export function listTotals(torrents: readonly TorrentSummary[], theme: Theme): string {
  const down = torrents.reduce((sum, t) => sum + t.downloadSpeed, 0);
  const up = torrents.reduce((sum, t) => sum + t.uploadSpeed, 0);
  const parts = [`${torrents.length} torrent${torrents.length === 1 ? '' : 's'}`, stateCounts(torrents)].filter((p) => p !== '');
  return theme.dim(parts.join(' · ')) + (down > 0 || up > 0 ? `  ${theme.download(`↓ ${formatRate(down)}`)}  ${theme.upload(`↑ ${formatRate(up)}`)}` : '');
}

/** What the queue means for one torrent, for `show`: why it waits, or why it doesn't. */
function queueRows(
  t: TorrentDetail,
  row: (label: string, value: string) => string,
  theme: Theme,
  configPath: string | undefined,
  homedir: string | undefined,
): string[] {
  if (t.state === 'queued' && t.queue) {
    return [
      row('Queue', `Waiting its turn to ${t.queue.kind === 'download' ? 'download' : 'share'}, ${placeInLine(t.queue.position)}: ${queueSlots(t.queue)}`),
      row('', theme.dim(changeLimit(t.queue.kind, configPath, homedir))),
      row('', theme.dim(`To start it now anyway: bittorrent-ts resume --force ${t.number}`)),
    ];
  }
  if (t.forced) return [row('Queue', 'Forced to start: runs whatever the limits, until paused')];
  if (t.stalled) return [row('Queue', theme.dim("Nobody to download from for a long time, so it doesn't hold up the others"))];
  return [];
}

/** A local date and time, `2026-12-21 14:05`. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** `show`: everything about one torrent, then its files. */
export function renderShow(t: TorrentDetail, { theme, width, now = Date.now(), homedir, configPath }: ViewOptions): string[] {
  const row = (label: string, value: string): string => `  ${theme.label(label.padEnd(12))}${value}`;
  const f = fraction(t);
  const status = [
    stateText(t, theme, now),
    t.peers && t.state === 'downloading' ? `connected to ${people(t.peers)}` : '',
    t.downloadSpeed > 0 ? theme.download(`↓ ${formatRate(t.downloadSpeed)}`) : '',
    t.uploadSpeed > 0 ? theme.upload(`↑ ${formatRate(t.uploadSpeed)}`) : '',
    t.etaSeconds !== undefined ? timeLeft(t.etaSeconds) : '',
  ].filter((s) => s !== '');
  const barWidth = Math.max(10, Math.min(30, width - 50));
  const progress =
    f === undefined
      ? theme.dim('not known until its details arrive')
      : `${!theme.color ? '' : `${theme.bar(f, barWidth, f >= 1 ? 'good' : 'download')} `}${theme.heading(percent(t))}` +
        `  ${formatSize(t.doneBytes)} of ${formatSize(t.size ?? 0)}`;
  const lines = [theme.heading(displayName(t)), row('Status', status.join(theme.dim(' · '))), row('Progress', progress)];
  if (t.state === 'failed') {
    for (const [label, text] of problemRows(t, `run bittorrent-ts resume ${t.number}`)) {
      lines.push(row(label, (label === 'Details' ? theme.dim : theme.error)(printable(text))));
    }
  }
  if (t.warning !== undefined && t.state !== 'failed') lines.push(row('Warning', theme.warning(printable(t.warning))));
  lines.push(...queueRows(t, row, theme, configPath, homedir));
  lines.push(row('Saving to', displayPath(t.outputPath ?? t.outputDir + path.sep, homedir)));
  lines.push(row('Number', `${t.number}`));
  lines.push(row('Info hash', t.infoHash));
  lines.push(row('Added', formatTime(t.addedAt)));
  if (t.completedAt !== undefined) lines.push(row('Completed', formatTime(t.completedAt)));
  lines.push(
    row(
      'Transferred',
      `${theme.download(`↓ ${formatSize(t.downloadedBytes)}`)}  ${theme.upload(`↑ ${formatSize(t.uploadedBytes)}`)}  ratio ${ratio(t)}` +
        (t.activeSeconds > 0 ? theme.dim(`  over ${formatDuration(t.activeSeconds * 1000)}`) : ''),
    ),
  );
  if (t.pieceCount !== undefined && t.pieceLength !== undefined) {
    lines.push(row('Pieces', `${t.pieceCount} of ${formatBytes(t.pieceLength)}`));
  }
  lines.push(row('Sharing', t.seed ? 'keeps sharing with others after it finishes' : 'stops when it finishes'));
  if (t.private) lines.push(row('Private', 'yes: peers come only from its trackers'));
  for (const [i, tracker] of (t.trackers ?? []).entries()) {
    lines.push(row(i === 0 ? 'Trackers' : '', printable(tracker)));
  }
  lines.push(row('Source', t.magnet !== undefined ? 'magnet link' : '.torrent file'));
  if (t.files !== undefined) {
    lines.push('', theme.heading(`Files (${t.files.length})`));
    const sizeWidth = Math.max(...t.files.map((file) => formatSize(file.size).length));
    for (const file of t.files) {
      lines.push(`  ${padStart(formatSize(file.size), sizeWidth)}  ${printable(file.path)}`);
    }
  }
  return lines.map((line) => truncate(line, width));
}
