import * as path from 'path';
import { formatBytes, formatDuration, formatRate, formatSize, percentText } from '../format';
import { displayPath, formatTime, ratio } from '../list-view';
import { AnnounceStatus, FileDetail, PeerDetail, PeerSource, TorrentDetail, TorrentSummary } from '../summary';
import { charWidth, padEnd, padStart, truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import type { Area } from './list-view';
import { sparkline, SpeedSamples } from './sparkline';
import { pauseOrResume } from '../torrent-actions';
import { problemRows, problemWords } from '../wording';
import { wrapText } from './dialog';

/**
 * The tabs of the show view (Story 42), each a pure function of a
 * `TorrentDetail` and the room it has. Untrusted text (paths, client names,
 * tracker URLs and errors) goes through `printable()` here, at display time.
 */

/** Without color the terminal may well be without Unicode too, as in `formatProgressLine`. */
export function plainGlyphs(theme: Theme): boolean {
  return !theme.color || theme.symbols.barFull === '#';
}

/**
 * What a tab draws: fixed lines above and below, and rows in between that
 * the show view scrolls. Rows are drawn only when they're on screen, so 500
 * peers cost no more than the 20 that fit.
 */
export interface TabBody {
  head: string[];
  count: number;
  row(index: number, selected: boolean): string;
  /** A row's identity, for selections that stay on it while the rows re-sort. Only for tabs with a selection. */
  key?(index: number): string;
  foot: string[];
}

/** A tab that's only a few lines. */
export function linesBody(lines: string[], foot: string[] = []): TabBody {
  return { head: [], count: lines.length, row: (i) => lines[i] ?? '', foot };
}

/** `4m 12s`, `12s`, `1h 4m` or `2d 3h`: a time span for people, to the nearest second. */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

/** The selection marker, as in the list. */
export function marker(selected: boolean, theme: Theme): string {
  return selected ? theme.heading(theme.download(theme.symbols.selected)) : ' ';
}

/**
 * Shortens `text` to `width` columns by cutting out its middle: `abc…xyz`.
 * Measures wide characters; expects text without color codes.
 */
export function truncateMiddle(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  if (width <= 1) return width === 1 ? '…' : '';
  const chars = [...text];
  const room = width - 1;
  let head = '';
  let used = 0;
  for (const c of chars) {
    const w = charWidth(c.codePointAt(0) as number);
    if (used + w > Math.ceil(room / 2)) break;
    head += c;
    used += w;
  }
  let tail = '';
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const c = chars[i] as string;
    const w = charWidth(c.codePointAt(0) as number);
    if (used + w > room) break;
    tail = c + tail;
    used += w;
  }
  return `${head}…${tail}`;
}

/** A path shortened in the middle, keeping the file's name whole when it can: `dir/…/name.ext`. */
export function shortenPath(p: string, width: number): string {
  if (visibleWidth(p) <= width) return p;
  const parts = p.split('/');
  const name = parts.at(-1) as string;
  if (parts.length > 1) {
    const withFirst = `${parts[0]}/…/${name}`;
    if (visibleWidth(withFirst) <= width) return withFirst;
    if (visibleWidth(name) + 2 <= width) return `…/${name}`;
  }
  return truncateMiddle(name, width);
}

/**
 * A whole path in `width` columns, cut in the middle of its directories so
 * that its name stays whole when it can: `/home/me/Do…ads/ubuntu.iso`.
 */
export function truncatePath(p: string, width: number): string {
  if (visibleWidth(p) <= width) return p;
  const name = p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
  const room = width - visibleWidth(name);
  return room >= 8 ? truncateMiddle(p.slice(0, p.length - name.length), room) + name : truncateMiddle(p, width);
}

interface Column<T> {
  header: string;
  width: number;
  /** Lower ones are left out first when the terminal is narrow. */
  priority: number;
  right?: boolean;
  text(row: T): string;
}

/** The columns that fit in `width` next to a free column of at least `flex` (0 for none), dropping the least important first. */
function fitColumns<T>(columns: Column<T>[], width: number, flex: number): Column<T>[] {
  let shown = columns;
  const used = (list: Column<T>[]): number => list.reduce((sum, c) => sum + c.width + 2, 3);
  while (shown.length > 1 && used(shown) + flex > width) {
    const lowest = Math.min(...shown.map((c) => c.priority));
    shown = shown.filter((c) => c.priority !== lowest);
  }
  return shown;
}

function cell<T>(c: Column<T>, text: string): string {
  return c.right ? padStart(truncate(text, c.width), c.width) : padEnd(text, c.width);
}

/** `text` in lines of at most `width` columns, each indented by one, broken between words. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && visibleWidth(`${line} ${word}`) > width - 1) {
      lines.push(` ${line}`);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  return [...lines, ` ${line}`];
}

/** A tab with only something to say, and maybe a hint below it. */
export function message({ theme, width }: Area, text: string, hint?: string): TabBody {
  return linesBody([...wrap(text, width), ...(hint !== undefined ? ['', ...wrap(hint, width).map((l) => theme.dim(l))] : [])]);
}

// Summary

/** What can be done with the torrent now, by the key that does it. */
export function summaryActions(t: TorrentSummary): Array<{ key: string; label: string }> {
  const pause = t.missingFiles ? 'Download it again' : t.state === 'failed' ? 'Try again now' : pauseOrResume(t) === 'pause' ? 'Pause' : 'Resume';
  return [
    ...(t.state === 'queued' ? [{ key: 'F', label: 'Start now' }] : []),
    ...(t.state === 'done' ? [] : [{ key: 'p', label: pause }]),
    ...(t.missingFiles ? [] : [{ key: 'O', label: 'Open folder' }]),
    { key: 'd', label: 'Remove' },
  ];
}

/**
 * What matters to someone who only wants the file: any problem, where it is,
 * how big, since when; then what they can do, to choose with the arrows.
 */
export function summaryTab(t: TorrentSummary & Pick<Partial<TorrentDetail>, 'files'>, area: Area, homedir?: string): TabBody {
  const { theme, width, height } = area;
  const labelWidth = 12;
  const room = Math.max(1, width - labelWidth - 1);
  const row = (label: string, value: string): string => ` ${theme.label(label.padEnd(labelWidth))}${value}`;
  const rows: string[] = [];
  if (t.state === 'failed') {
    const { what, todo } = problemWords(t, 'press p');
    for (const [label, text, color] of [['Problem', what, theme.error], ['What to do', todo, String]] as const) {
      if (text !== undefined) wrapText(printable(text), room, 3).forEach((line, i) => rows.push(row(i === 0 ? label : '', color(line))));
    }
  }
  const files = t.files?.length ?? 0;
  rows.push(row(t.state === 'done' || t.state === 'seeding' ? 'Saved in' : 'Saving in', truncatePath(displayPath(t.outputPath ?? t.outputDir + path.sep, homedir), room)));
  if (t.size !== undefined) rows.push(row('Size', `${formatSize(t.size)}${files > 1 ? ` in ${files} files` : ''}`));
  if (t.uploadedBytes > 0) rows.push(row('Shared', `${formatSize(t.uploadedBytes)} with others so far`));
  rows.push(row('Added', formatTime(t.addedAt)));
  if (t.completedAt !== undefined) rows.push(row('Finished', formatTime(t.completedAt)));
  const actions = summaryActions(t);
  // In a small terminal the actions stay, and the last rows go.
  const head = rows.length + 1 + actions.length <= height ? [...rows, ''] : rows.slice(0, Math.max(0, height - actions.length));
  return {
    head,
    count: actions.length,
    key: (i) => actions[i]?.key ?? '',
    row(i, selected) {
      const action = actions[i];
      return ` ${marker(selected, theme)} ${padEnd(selected ? theme.heading(action?.label ?? '') : (action?.label ?? ''), 18)} ${theme.dim(action?.key ?? '')}`;
    },
    foot: [],
  };
}

// General

/** Everything about the torrent, in two columns from 100 wide, with the speed sparklines underneath. */
export function generalTab(t: TorrentDetail, history: SpeedSamples, area: Area, homedir?: string): TabBody {
  const { theme, width } = area;
  const labelWidth = 12;
  const row = (label: string, value: string): string => ` ${theme.label(label.padEnd(labelWidth))}${value}`;
  const wide: string[] = [
    row('Saving to', shortenPath(displayPath(t.outputPath ?? t.outputDir + path.sep, homedir), Math.max(1, width - labelWidth - 1))),
    row('Info hash', t.infoHash),
  ];
  const run = (all: number, thisRun: number | undefined): string =>
    `${formatSize(all)}${thisRun !== undefined ? theme.dim(` · ${formatSize(thisRun)} this run`) : ''}`;
  const pairs: Array<[string, string]> = [
    ['Size', t.size === undefined ? theme.dim('not known yet') : formatSize(t.size)],
    ['Pieces', t.pieceCount !== undefined && t.pieceLength !== undefined ? `${t.pieceCount} of ${formatBytes(t.pieceLength)}` : '-'],
    ['Downloaded', run(t.downloadedBytes, t.runDownloadedBytes)],
    ['Uploaded', run(t.uploadedBytes, t.runUploadedBytes)],
    ['Ratio', ratio(t)],
    ['Peers', t.peers === undefined || t.knownPeers === undefined ? '-' : `${t.peers} connected · ${t.knownPeers} known`],
    ['Wasted', t.wastedBytes === undefined ? '-' : `${formatSize(t.wastedBytes)}${t.corruptPieces ? theme.warning(` · ${t.corruptPieces} corrupt`) : ''}`],
    ['Added', formatTime(t.addedAt)],
    ['Completed', t.completedAt !== undefined ? formatTime(t.completedAt) : '-'],
    ['Active for', formatDuration(t.activeSeconds * 1000)],
    ['Port', t.port === undefined ? '-' : `${t.port}${t.externalPort !== undefined && t.externalPort !== t.port ? theme.dim(` (router: ${t.externalPort})`) : ''}`],
    ['Source', t.magnet !== undefined ? 'magnet link' : '.torrent file'],
    ['Private', t.private ? 'yes' : 'no'],
    ['Seed', t.seed ? 'yes, when done' : 'no'],
  ];
  const lines = [...wide];
  if (width >= 100) {
    const half = Math.floor((width - 1) / 2);
    for (let i = 0; i < pairs.length; i += 2) {
      const [a, b] = [pairs[i], pairs[i + 1]];
      const left = a ? padEnd(row(...a), half) : '';
      lines.push(b ? `${left} ${row(...b)}` : left);
    }
  } else {
    lines.push(...pairs.map((p) => row(...p)));
  }
  if (t.comment !== undefined && t.comment !== '') lines.push(row('Comment', printable(t.comment)));
  if (t.createdBy !== undefined && t.createdBy !== '') lines.push(row('Created by', printable(t.createdBy)));
  if (t.state === 'failed') {
    for (const [label, text] of problemRows(t, 'press p')) lines.push(row(label, (label === 'Details' ? theme.dim : theme.error)(printable(text))));
  } else if (t.error !== undefined) {
    lines.push(row('Last error', theme.error(printable(t.error))));
  }
  if (t.warning !== undefined) lines.push(row('Warning', theme.warning(printable(t.warning))));
  lines.push('', ...speedLines(history, area, labelWidth));
  return linesBody(lines);
}

/** The ↓ and ↑ sparklines of the last two minutes, each with its peak. */
function speedLines(history: SpeedSamples, { theme, width }: Area, labelWidth: number): string[] {
  const plain = plainGlyphs(theme);
  const line = (label: string, values: readonly number[], color: (s: string) => string): string => {
    const peak = Math.max(0, ...values);
    const peakText = `  peak ${formatRate(peak)}`;
    const room = Math.max(0, width - 1 - labelWidth - visibleWidth(peakText));
    return ` ${theme.label(label.padEnd(labelWidth))}${color(sparkline(values, room, plain))}${theme.dim(peakText)}`;
  };
  if (history.down.length === 0) return [` ${theme.label('Speeds'.padEnd(labelWidth))}${theme.dim('shown from the next second')}`];
  return [
    line('↓ last 2 min', history.down, theme.download),
    line('↑ last 2 min', history.up, theme.upload),
  ];
}

// Files

interface Sort<T> {
  label: string;
  compare(a: T, b: T): number;
}

const fileFraction = (f: FileDetail): number => (f.size === 0 ? 1 : (f.doneBytes ?? 0) / f.size);

export const FILE_SORTS: ReadonlyArray<Sort<FileDetail>> = [
  { label: 'name', compare: (a, b) => a.path.localeCompare(b.path) },
  { label: 'size', compare: (a, b) => b.size - a.size || a.path.localeCompare(b.path) },
  { label: 'progress', compare: (a, b) => fileFraction(b) - fileFraction(a) || a.path.localeCompare(b.path) },
];

/** The files, sorted. */
export function sortedFiles(t: TorrentDetail, sort: number): FileDetail[] {
  return [...(t.files ?? [])].sort((FILE_SORTS[sort] ?? (FILE_SORTS[0] as Sort<FileDetail>)).compare);
}

/** A table of the files: path (shortened in the middle), size, progress bar and percentage. */
export function filesTab(t: TorrentDetail, sort: number, { theme, width }: Area): TabBody {
  const files = sortedFiles(t, sort);
  const known = files.some((f) => f.doneBytes !== undefined);
  const barWidth = known && width >= 60 ? Math.min(20, Math.floor(width / 6)) : 0;
  const progressWidth = known ? (barWidth > 0 ? barWidth + 1 : 0) + 6 : 0;
  const pathWidth = Math.max(4, width - 3 - 2 - 9 - (known ? 2 + progressWidth : 0));
  const progress = (f: FileDetail): string => {
    if (f.doneBytes === undefined) return '';
    const fraction = fileFraction(f);
    const pct = padStart(fraction >= 1 ? theme.good('100%') : percentText(fraction), 6);
    return `  ${barWidth > 0 ? `${theme.bar(fraction, barWidth, fraction >= 1 ? 'good' : 'download')} ` : ''}${pct}`;
  };
  const head = [theme.dim(`   ${padEnd('Path', pathWidth)}  ${padStart('Size', 9)}${known ? `  ${padStart('Done', progressWidth)}` : ''}`)];
  const foot: string[] = [];
  if (!known && files.length > 0) foot.push('', ...wrap('How much of each file is done shows while the torrent runs.', width).map((l) => theme.dim(l)));
  return {
    head,
    count: files.length,
    key: (i) => files[i]?.path ?? '',
    row(i, selected) {
      const f = files[i] as FileDetail;
      const name = padEnd(shortenPath(printable(f.path), pathWidth), pathWidth);
      return ` ${marker(selected, theme)} ${selected ? theme.selected(name) : name}  ${padStart(formatSize(f.size), 9)}${progress(f)}`;
    },
    foot,
  };
}

// Peers

/** Peer flags, as other clients show them, for the `?` overlay. */
export const PEER_FLAGS: ReadonlyArray<[string, string]> = [
  ['D d', 'Downloading from it; d: we want to, but it is choking us'],
  ['U u', 'Uploading to it; u: it wants to, but we are choking it'],
  ['O', 'It has our rotating (optimistic) upload slot'],
  ['S', 'Snubbed: it left a request of ours unanswered for a while'],
  ['I', 'It connected to us'],
  ['X H', 'We found it through PEX, or the DHT'],
];

export function peerFlags(p: PeerDetail): string {
  return [
    p.amInterested ? (p.peerChoking ? 'd' : 'D') : '',
    p.peerInterested ? (p.amChoking ? 'u' : 'U') : '',
    p.optimistic ? 'O' : '',
    p.snubbed ? 'S' : '',
    p.source === 'incoming' ? 'I' : '',
    p.source === 'pex' ? 'X' : '',
    p.source === 'dht' ? 'H' : '',
  ].join('');
}

/** `1.2.3.4:6881`, or `[::1]:6881`. */
export function peerAddress(p: Pick<PeerDetail, 'ip' | 'port'>): string {
  return p.ip.includes(':') ? `[${p.ip}]:${p.port}` : `${p.ip}:${p.port}`;
}

const SOURCE_NAMES: Record<PeerSource, string> = { tracker: 'tracker', dht: 'DHT', pex: 'PEX', magnet: 'magnet', incoming: 'incoming' };

const byAddress = (a: PeerDetail, b: PeerDetail): number => peerAddress(a).localeCompare(peerAddress(b));

export const PEER_SORTS: ReadonlyArray<Sort<PeerDetail>> = [
  { label: '↓ speed', compare: (a, b) => b.downloadSpeed - a.downloadSpeed || byAddress(a, b) },
  { label: '↑ speed', compare: (a, b) => b.uploadSpeed - a.uploadSpeed || byAddress(a, b) },
  { label: 'progress', compare: (a, b) => b.progress - a.progress || byAddress(a, b) },
  { label: 'address', compare: byAddress },
  { label: 'client', compare: (a, b) => (a.client ?? '\uffff').localeCompare(b.client ?? '\uffff') || byAddress(a, b) },
];

/** A table of the connected peers. */
export function peersTab(t: TorrentDetail, sort: number, area: Area): TabBody {
  const { theme, width } = area;
  if (t.peerList === undefined) {
    return message(area, "No peers: the torrent isn't running.", t.state === 'paused' ? 'Resume it to connect to peers.' : undefined);
  }
  if (t.peerList.length === 0) {
    const known = t.knownPeers ? `${t.knownPeers} known, none connected yet.` : 'None known yet.';
    return message(area, `No peers connected. ${known}`);
  }
  const peers = [...t.peerList].sort((PEER_SORTS[sort] ?? (PEER_SORTS[0] as Sort<PeerDetail>)).compare);
  const addressWidth = Math.min(47, Math.max(15, ...peers.slice(0, 1000).map((p) => peerAddress(p).length)));
  const speed = (bps: number, color: (s: string) => string): string => (bps > 0 ? color(formatRate(bps)) : theme.dim('-'));
  const columns = fitColumns<PeerDetail>(
    [
      { header: 'Address', width: addressWidth, priority: 9, text: (p) => peerAddress(p) },
      { header: 'Client', width: 18, priority: 4, text: (p) => (p.client !== undefined ? printable(p.client) : theme.dim('unknown')) },
      { header: 'Flags', width: 6, priority: 7, text: peerFlags },
      { header: 'Has', width: 5, priority: 6, right: true, text: (p) => `${Math.floor(p.progress * 100)}%` },
      { header: '↓', width: 11, priority: 8, right: true, text: (p) => speed(p.downloadSpeed, theme.download) },
      { header: '↑', width: 11, priority: 5, right: true, text: (p) => speed(p.uploadSpeed, theme.upload) },
      { header: 'From', width: 8, priority: 3, text: (p) => SOURCE_NAMES[p.source] ?? p.source },
    ],
    width,
    0,
  );
  return {
    head: [theme.dim(`   ${columns.map((c) => cell(c, c.header)).join('  ')}`.trimEnd())],
    count: peers.length,
    key: (i) => (peers[i] ? peerAddress(peers[i]) : ''),
    row(i, selected) {
      const p = peers[i] as PeerDetail;
      const cells = columns.map((c, n) => {
        const text = cell(c, c.text(p));
        return n === 0 && selected ? theme.selected(text) : text;
      });
      return ` ${marker(selected, theme)} ${cells.join('  ')}`.trimEnd();
    },
    foot: [],
  };
}

// Trackers

function statusWord(status: AnnounceStatus, theme: Theme): string {
  switch (status) {
    case 'working':
      return theme.good('Working');
    case 'updating':
      return theme.warning('Announcing');
    case 'error':
      return theme.error('Error');
    case 'not-contacted':
      return theme.dim('Not yet');
  }
}

interface TrackerRow {
  tier: string;
  status: string;
  peers?: number;
  swarm?: string;
  last?: string;
  next?: string;
  what: string;
  error?: string;
}

/** One row per tracker, then DHT and PEX, with errors on the line below. */
export function trackersTab(t: TorrentDetail, area: Area): TabBody {
  const { theme, width, now } = area;
  const since = (iso: string | undefined): string | undefined => (iso === undefined ? undefined : `${shortDuration(now - Date.parse(iso))} ago`);
  const until = (iso: string | undefined): string | undefined => {
    if (iso === undefined) return undefined;
    const ms = Date.parse(iso) - now;
    return ms <= 0 ? 'now' : `in ${shortDuration(ms)}`;
  };
  if (t.trackerList === undefined) {
    const urls = t.trackers ?? [];
    const lines = urls.map((url) => ` ${theme.dim('-')}  ${printable(url)}`);
    const note = urls.length === 0 ? "No trackers, and nothing to announce while the torrent isn't running." : "Not announcing: the torrent isn't running.";
    return linesBody([...lines, ...(lines.length > 0 ? [''] : []), ...wrap(note, width).map((l) => theme.dim(l))]);
  }
  const rows: TrackerRow[] = t.trackerList.map((tr) => ({
    tier: String(tr.tier + 1),
    status: statusWord(tr.status, theme),
    ...(tr.peers !== undefined && { peers: tr.peers }),
    ...((tr.seeders !== undefined || tr.leechers !== undefined) && { swarm: `${tr.seeders ?? '?'}/${tr.leechers ?? '?'}` }),
    ...optional('last', since(tr.lastAnnounceAt)),
    ...optional('next', until(tr.nextAnnounceAt)),
    what: printable(tr.url),
    ...(tr.error !== undefined && { error: printable(tr.error) }),
  }));
  if (t.dht) {
    rows.push({
      tier: '',
      status: statusWord(t.dht.status, theme),
      peers: t.dht.peers,
      ...optional('last', since(t.dht.lastLookupAt)),
      ...optional('next', until(t.dht.nextLookupAt)),
      what: `DHT ${theme.dim(`(${t.dht.nodes} node${t.dht.nodes === 1 ? '' : 's'})`)}`,
      ...(t.dht.error !== undefined && { error: printable(t.dht.error) }),
    });
  }
  if (t.pex) rows.push({ tier: '', status: statusWord('working', theme), peers: t.pex.peers, what: 'PEX' });
  if (rows.length === 0) return message(area, 'No trackers, and the DHT is off.');
  const dash = theme.dim('-');
  const columns = fitColumns<TrackerRow>(
    [
      { header: 'Tier', width: 4, priority: 2, right: true, text: (r) => r.tier },
      { header: 'Status', width: 10, priority: 9, text: (r) => r.status },
      { header: 'Peers', width: 5, priority: 8, right: true, text: (r) => (r.peers !== undefined ? String(r.peers) : dash) },
      { header: 'Seed/leech', width: 10, priority: 3, right: true, text: (r) => r.swarm ?? dash },
      { header: 'Last', width: 10, priority: 4, text: (r) => r.last ?? dash },
      { header: 'Next', width: 11, priority: 5, text: (r) => r.next ?? dash },
    ],
    width,
    16,
  );
  const lines: string[] = [];
  const indent = 3 + columns.reduce((sum, c) => sum + c.width + 2, 0);
  for (const r of rows) {
    lines.push(`   ${columns.map((c) => cell(c, c.text(r))).join('  ')}  ${r.what}`);
    if (r.error !== undefined) lines.push(theme.error(`${' '.repeat(indent + 2 <= width / 2 ? indent + 2 : 5)}${r.error}`));
  }
  return { head: [theme.dim(`   ${columns.map((c) => cell(c, c.header)).join('  ')}  Tracker`)], count: lines.length, row: (i) => lines[i] ?? '', foot: [] };
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

// Pieces

export interface PieceCell {
  /** Of the pieces in this cell, the fraction we have. */
  fraction: number;
  inProgress: boolean;
}

/**
 * The piece map's cells: one per piece, or one per group of `perCell`
 * pieces when there are more pieces than `cells`. The last group can be
 * smaller; its fraction is of the pieces it has.
 */
export function pieceCells(bitfield: Buffer, count: number, inProgress: readonly number[], cells: number): { perCell: number; cells: PieceCell[] } {
  const perCell = Math.max(1, Math.ceil(count / Math.max(1, cells)));
  const groups = Math.ceil(count / perCell);
  const have = new Uint32Array(groups);
  const active = new Uint8Array(groups);
  for (let i = 0; i < count; i += 1) {
    if (((bitfield[i >> 3] ?? 0) & (0x80 >> (i & 7))) !== 0) {
      const g = Math.floor(i / perCell);
      have[g] = (have[g] as number) + 1;
    }
  }
  for (const piece of inProgress) {
    if (piece >= 0 && piece < count) active[Math.floor(piece / perCell)] = 1;
  }
  return {
    perCell,
    cells: Array.from({ length: groups }, (_, g) => ({
      fraction: (have[g] as number) / Math.min(perCell, count - g * perCell),
      inProgress: active[g] === 1,
    })),
  };
}

type CellStyle = 'good' | 'download' | 'dim' | 'warning';

/** One cell of the map: `░▒▓█` by how much is done, or `.:#` without Unicode; pieces in progress stand out. */
function cellGlyph(c: PieceCell, plain: boolean): [string, CellStyle] {
  if (plain) {
    if (c.inProgress) return ['+', 'warning'];
    return [c.fraction >= 1 ? '#' : c.fraction > 0 ? ':' : '.', 'dim'];
  }
  if (c.inProgress) return [c.fraction >= 0.5 ? '▓' : '▒', 'warning'];
  if (c.fraction >= 1) return ['█', 'good'];
  return c.fraction > 0 ? [c.fraction >= 0.5 ? '▓' : '▒', 'download'] : ['░', 'dim'];
}

/** A row of cells, colored in runs rather than cell by cell, so that a big map stays a small write. */
function cellRow(cells: readonly PieceCell[], theme: Theme): string {
  const plain = plainGlyphs(theme);
  let out = '';
  let run = '';
  let style: CellStyle | undefined;
  const flush = (): void => {
    if (style !== undefined && run !== '') out += theme[style](run);
    run = '';
  };
  for (const c of cells) {
    const [glyph, s] = cellGlyph(c, plain);
    if (s !== style) {
      flush();
      style = s;
    }
    run += glyph;
  }
  flush();
  return out;
}

/** The piece map, sized to the room it has, with its legend and "N of M pieces" underneath. */
export function piecesTab(t: TorrentDetail, area: Area): TabBody {
  const { theme, width, height } = area;
  const count = t.pieceCount ?? 0;
  let pieces = t.pieces;
  if (pieces === undefined && t.state === 'done' && count > 0) {
    // Done means every piece was there when it stopped.
    pieces = { done: count, missing: 0, inProgress: [], bitfield: Buffer.alloc(Math.ceil(count / 8), 0xff).toString('hex') };
  }
  if (pieces === undefined) {
    return message(area, 'The piece map is available while the torrent runs.');
  }
  const columns = Math.max(1, width - 2);
  const rows = Math.max(1, height - 2);
  const { perCell, cells } = pieceCells(Buffer.from(pieces.bitfield, 'hex'), count, pieces.inProgress, columns * rows);
  const lines: string[] = [];
  for (let i = 0; i < cells.length; i += columns) {
    lines.push(` ${cellRow(cells.slice(i, i + columns), theme)}`);
  }
  const plain = plainGlyphs(theme);
  const entries = [
    plain ? '# have' : `${theme.good('█')} have`,
    ...(perCell > 1 ? [plain ? ': some' : `${theme.download('▓▒')} some`] : []),
    plain ? '. missing' : `${theme.dim('░')} missing`,
    plain ? '+ downloading' : `${theme.warning('▒')} downloading`,
  ];
  // Closer together when that's what it takes to fit.
  const legend = [entries.join('  '), entries.join(' ')].find((l) => visibleWidth(l) < width) ?? entries.join(' ');
  const counts = [
    `${pieces.done} of ${count} pieces`,
    ...(pieces.inProgress.length > 0 ? [`${pieces.inProgress.length} downloading`] : []),
    ...(perCell > 1 ? [`${perCell} pieces a cell`] : []),
  ].join(' · ');
  return { head: [], count: lines.length, row: (i) => lines[i] ?? '', foot: [` ${counts}`, ` ${legend}`] };
}
