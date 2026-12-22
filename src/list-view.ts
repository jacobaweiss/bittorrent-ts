import * as os from 'os';
import * as path from 'path';
import { formatBytes, formatDuration, formatSpeed } from './format';
import { QueueInfo, TorrentDetail, TorrentSummary } from './summary';
import { padEnd, padStart, truncate, visibleWidth } from './text-width';
import { printable, Theme } from './theme';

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

/** A torrent's name to show, or its short info hash before the metadata says. */
export function displayName(t: { name: string; infoHash: string }): string {
  return printable(t.name) || t.infoHash.slice(0, 8);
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

/** `45.2%`, rounded down so that it says 100% only when it's all there. */
export function percentText(f: number): string {
  return f >= 1 ? '100%' : `${(Math.floor(f * 1000) / 10).toFixed(1)}%`;
}

export function ratio(t: Pick<TorrentSummary, 'size' | 'uploadedBytes'>): string {
  return t.size === undefined || t.size === 0 ? '-' : (t.uploadedBytes / t.size).toFixed(2);
}

/** `1st`, `2nd`, `3rd`, `11th`. */
export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}

/** What the torrent is doing, in a word or three, colored. */
export function stateText(
  t: Pick<TorrentSummary, 'state' | 'checkPercent' | 'peers' | 'retryAt'> & Partial<Pick<TorrentSummary, 'missingFiles' | 'queue'>>,
  theme: Theme,
  now = Date.now(),
): string {
  switch (t.state) {
    case 'starting':
      return theme.dim('Starting');
    case 'metadata':
      return theme.warning('Getting metadata');
    case 'checking':
      return theme.warning(`Checking ${t.checkPercent ?? 0}%`);
    case 'downloading':
      return t.peers === 0 ? theme.warning('Waiting for peers') : theme.download('Downloading');
    case 'seeding':
      return theme.good('Seeding');
    case 'queued':
      return theme.dim(t.queue ? `Queued (${ordinal(t.queue.position)})` : 'Queued');
    case 'done':
      return theme.good('Done');
    case 'paused':
      return theme.dim('Paused');
    case 'failed':
      if (t.missingFiles) return theme.error('Files missing');
      return t.retryAt !== undefined
        ? theme.error(`Retry in ${formatDuration(Math.max(0, Date.parse(t.retryAt) - now))}`)
        : theme.error('Failed');
    case 'stopped':
      return theme.warning('Stopped');
  }
}

/** `3 downloading, limit 3`: what a queued torrent waits for. */
export function queueSlots(queue: QueueInfo): string {
  return `${queue.active} ${queue.kind === 'download' ? 'downloading' : 'seeding'}, limit ${queue.limit}`;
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
    const what = `${n === 1 ? 'waits its' : 'wait their'} turn to ${kind === 'download' ? 'download' : 'seed'}`;
    lines.push(`${n} queued ${what} (${queueSlots(first)}). ${theme.dim(changeLimit(kind, configPath, homedir))}`);
  }
  return lines;
}

function eta(t: TorrentSummary): string {
  return t.etaSeconds === undefined ? '' : formatDuration(t.etaSeconds * 1000);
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
export function renderList(torrents: readonly TorrentSummary[], { theme, width, now = Date.now() }: ViewOptions): string[] {
  const numberWidth = Math.max(1, ...torrents.map((t) => String(t.number).length));
  const statusWidth = Math.min(18, Math.max(6, ...torrents.map((t) => visibleWidth(stateText(t, theme, now)))));
  const all: Column[] = [
    { header: '#', width: numberWidth, priority: 9, right: true, text: (t) => theme.dim(String(t.number)) },
    { header: 'Done', width: 6, priority: 8, right: true, text: (t) => (fraction(t) === 1 ? theme.good(percent(t)) : percent(t)) },
    { header: 'Status', width: statusWidth, priority: 7, text: (t) => stateText(t, theme, now) },
    { header: 'Size', width: 9, priority: 4, right: true, text: (t) => (t.size === undefined ? '-' : formatBytes(t.size)) },
    { header: '↓', width: 11, priority: 3, right: true, optional: true, text: (t) => (t.downloadSpeed > 0 ? theme.download(formatSpeed(t.downloadSpeed)) : '') },
    { header: '↑', width: 11, priority: 2, right: true, optional: true, text: (t) => (t.uploadSpeed > 0 ? theme.upload(formatSpeed(t.uploadSpeed)) : '') },
    { header: 'ETA', width: 8, priority: 1, right: true, optional: true, text: eta },
    { header: 'Ratio', width: 5, priority: 0, right: true, text: ratio },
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
    if (t.state === 'failed' && t.error !== undefined) {
      lines.push(theme.error(`${indent}${printable(t.error)}`));
    }
  }
  return lines.map((line) => truncate(line, width));
}

/** `list` in a pipe: tab-separated, no header, nothing rounded. */
export function plainList(torrents: readonly TorrentSummary[]): string[] {
  return torrents.map((t) =>
    [t.number, t.infoHash, t.state, t.doneBytes, t.size ?? '', Math.round(t.downloadSpeed), Math.round(t.uploadSpeed), displayName(t)].join('\t'),
  );
}

/** Totals for the line under the list. */
export function listTotals(torrents: readonly TorrentSummary[], theme: Theme): string {
  const down = torrents.reduce((sum, t) => sum + t.downloadSpeed, 0);
  const up = torrents.reduce((sum, t) => sum + t.uploadSpeed, 0);
  const counts = new Map<string, number>();
  for (const t of torrents) {
    const word = t.state === 'metadata' || t.state === 'checking' || t.state === 'starting' ? 'starting' : t.state;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const parts = [`${torrents.length} torrent${torrents.length === 1 ? '' : 's'}`, ...[...counts].map(([word, n]) => `${n} ${word}`)];
  return theme.dim(parts.join(' · ')) + (down > 0 || up > 0 ? `  ${theme.download(`↓ ${formatSpeed(down)}`)}  ${theme.upload(`↑ ${formatSpeed(up)}`)}` : '');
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
    const slot = t.queue.kind === 'download' ? 'a download slot' : 'a seeding slot';
    const place = t.queue.position === 1 ? 'next in line' : `${ordinal(t.queue.position)} in line`;
    return [
      row('Queue', `Waiting for ${slot}, ${place}: ${queueSlots(t.queue)}`),
      row('', theme.dim(changeLimit(t.queue.kind, configPath, homedir))),
      row('', theme.dim(`To start it now anyway: bittorrent-ts resume --force ${t.number}`)),
    ];
  }
  if (t.forced) return [row('Queue', 'Forced to start: runs whatever the limits, until paused')];
  if (t.stalled) return [row('Queue', theme.dim("No peer for a long time, so it doesn't hold up the queue"))];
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
    t.peers !== undefined && t.state !== 'done' && t.state !== 'paused' ? `${t.peers} peer${t.peers === 1 ? '' : 's'}` : '',
    t.downloadSpeed > 0 ? theme.download(`↓ ${formatSpeed(t.downloadSpeed)}`) : '',
    t.uploadSpeed > 0 ? theme.upload(`↑ ${formatSpeed(t.uploadSpeed)}`) : '',
    t.etaSeconds !== undefined ? `ETA ${eta(t)}` : '',
  ].filter((s) => s !== '');
  const barWidth = Math.max(10, Math.min(30, width - 50));
  const progress =
    f === undefined
      ? theme.dim('not known until the metadata arrives')
      : `${theme.level === 0 ? '' : `${theme.bar(f, barWidth, f >= 1 ? 'good' : 'download')} `}${theme.heading(percent(t))}` +
        `  ${formatBytes(t.doneBytes)} of ${formatBytes(t.size ?? 0)}`;
  const lines = [theme.heading(displayName(t)), row('Status', status.join(theme.dim(' · '))), row('Progress', progress)];
  if (t.state === 'failed' && t.error !== undefined) lines.push(row('Error', theme.error(printable(t.error))));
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
      `${theme.download(`↓ ${formatBytes(t.downloadedBytes)}`)}  ${theme.upload(`↑ ${formatBytes(t.uploadedBytes)}`)}  ratio ${ratio(t)}` +
        (t.activeSeconds > 0 ? theme.dim(`  over ${formatDuration(t.activeSeconds * 1000)}`) : ''),
    ),
  );
  if (t.pieceCount !== undefined && t.pieceLength !== undefined) {
    lines.push(row('Pieces', `${t.pieceCount} of ${formatBytes(t.pieceLength)}`));
  }
  lines.push(row('Seed', t.seed ? 'yes: keeps uploading when done' : 'no: stops when done'));
  if (t.private) lines.push(row('Private', 'yes: peers come only from its trackers'));
  for (const [i, tracker] of (t.trackers ?? []).entries()) {
    lines.push(row(i === 0 ? 'Trackers' : '', printable(tracker)));
  }
  lines.push(row('Source', t.magnet !== undefined ? 'magnet link' : '.torrent file'));
  if (t.files !== undefined) {
    lines.push('', theme.heading(`Files (${t.files.length})`));
    const sizeWidth = Math.max(...t.files.map((file) => formatBytes(file.size).length));
    for (const file of t.files) {
      lines.push(`  ${padStart(formatBytes(file.size), sizeWidth)}  ${printable(file.path)}`);
    }
  }
  return lines.map((line) => truncate(line, width));
}
