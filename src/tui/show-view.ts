import { formatRate, formatSize, wholePercent } from '../format';
import { displayName, fraction, stateText } from '../list-view';
import { TorrentDetail, TorrentSummary } from '../summary';
import { padEnd, truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import { pauseOrResume } from '../torrent-actions';
import { isRunning, spread, stateSymbol } from '../torrent-rows';
import { people, problemText, problemWords, timeLeft } from '../wording';
import { Key } from './keys';
import type { Area } from './list-view';
import {
  FILE_SORTS,
  filesTab,
  generalTab,
  linesBody,
  message,
  PEER_SORTS,
  peersTab,
  piecesTab,
  shortenPath,
  sortedFiles,
  summaryTab,
  TabBody,
  trackersTab,
} from './show-tabs';
import { SpeedSamples } from './sparkline';

/**
 * Every page, in the order that ← and → go through. Those from `General` on
 * are inside the "Technical details" tab, which shows them as a second row.
 */
export const SHOW_TABS = ['Summary', 'Files', 'General', 'Peers', 'Trackers', 'Pieces'] as const;

/** The page to open for a name saved in `ui.json`; before Story 53 the first one was `Overview`. */
export function tabNamed(name: string | undefined): number {
  return Math.max(0, SHOW_TABS.findIndex((tab) => tab === name));
}

/** The smallest room the show view draws in: a 40×12 terminal, whose last column `Screen` leaves free. */
export const MIN_SHOW_SIZE = { width: 39, height: 12 };

/** What a key in the show view asks of the dashboard. */
export type ShowAction = { type: 'back' } | { type: 'quit' } | { type: 'step'; by: -1 | 1 } | { type: 'recheck' } | { type: 'act'; key: Key };

/** Every key of the show view, for the `?` overlay. */
export const SHOW_HELP: ReadonlyArray<[string, string]> = [
  ['← →  Tab  1-6', 'Summary, files, then the technical details: general, peers (seeders too), trackers, pieces'],
  ['↑ ↓  j k  PgUp PgDn', 'Choose an action, a file or a peer, or scroll'],
  ['Enter', 'On the summary: do the chosen action'],
  ['[  ]', 'The previous or next torrent in the list'],
  ['g G  Home End', 'The first or the last'],
  ['s', 'Sort the files or the peers'],
  ['c', 'Check every piece on disk again'],
  [',', 'Settings: where files go, limits, and technical ones'],
  ['?', 'Help'],
  ['Esc  q  h  Backspace', 'Back to the list'],
  ['Ctrl+C', 'Leave the dashboard; downloads carry on in the background'],
];

const SUMMARY = 0;
const FILES = 1;
const TECHNICAL = 2;
const PEERS = 3;
const TRACKERS = 4;

/**
 * Everything about one torrent (Stories 42 and 53): a header that stays, and
 * the pages in `SHOW_TABS`. It draws from the list's summary until the first detail arrives, and
 * keeps each tab's selection on its file or peer while the rows re-sort.
 */
export class ShowView {
  private detail: TorrentDetail | undefined;
  private fileSort = 0;
  private peerSort = 0;
  /** Per tab: the selected row's key and index (files, peers), and the first row shown. */
  private readonly selectedKey: Array<string | undefined> = SHOW_TABS.map(() => undefined);
  private readonly selectedIndex = SHOW_TABS.map(() => 0);
  private readonly scroll = SHOW_TABS.map(() => 0);
  /** From the last drawing, for keys that move: how many rows fit, and what they were. */
  private rowsShown = 10;
  private lastBody: TabBody | undefined;

  constructor(
    private summary: TorrentSummary,
    public tab = 0,
    private readonly history: (infoHash: string) => SpeedSamples = () => ({ down: [], up: [] }),
    private readonly homedir?: string,
  ) {}

  get infoHash(): string {
    return this.summary.infoHash;
  }

  /** The newest of the summary and the detail, for the header. */
  get torrent(): TorrentSummary {
    return this.detail ?? this.summary;
  }

  setSummary(summary: TorrentSummary): void {
    this.summary = summary;
    // The list's summary is a second fresher than nothing, but the detail has more.
    if (this.detail) this.detail = { ...this.detail, ...summary };
  }

  setDetail(detail: TorrentDetail): void {
    if (detail.infoHash === this.summary.infoHash) this.detail = detail;
  }

  handleKey(key: Key): ShowAction | undefined {
    switch (key) {
      case 'escape':
      case 'backspace':
      case 'h':
      case 'q':
        return { type: 'back' };
      case 'ctrl-c':
        return { type: 'quit' };
      case '[':
        return { type: 'step', by: -1 };
      case ']':
        return { type: 'step', by: 1 };
      case 'c':
        return { type: 'recheck' };
      case 'enter': {
        const action = this.tab === SUMMARY ? this.lastBody?.key?.(this.selectedIndex[SUMMARY]!) : undefined;
        return action ? { type: 'act', key: action } : undefined;
      }
      case 'right':
      case 'tab':
        this.tab = (this.tab + 1) % SHOW_TABS.length;
        break;
      case 'left':
      case 'shift-tab':
        this.tab = (this.tab + SHOW_TABS.length - 1) % SHOW_TABS.length;
        break;
      case 's':
        if (this.tab === FILES) this.fileSort = (this.fileSort + 1) % FILE_SORTS.length;
        if (this.tab === PEERS) this.peerSort = (this.peerSort + 1) % PEER_SORTS.length;
        break;
      case 'up':
      case 'k':
        this.move(-1);
        break;
      case 'down':
      case 'j':
        this.move(1);
        break;
      case 'pageup':
        this.move(-Math.max(1, this.rowsShown - 1));
        break;
      case 'pagedown':
        this.move(Math.max(1, this.rowsShown - 1));
        break;
      case 'home':
      case 'g':
        this.move(-Infinity);
        break;
      case 'end':
      case 'G':
        this.move(Infinity);
        break;
      default:
        if (/^[1-6]$/.test(key)) this.tab = Number(key) - 1;
        break;
    }
    return undefined;
  }

  private selectable(): boolean {
    return this.tab === SUMMARY || this.tab === FILES || this.tab === PEERS;
  }

  /** Moves the selection (actions, files, peers) or scrolls (the other tabs). */
  private move(by: number): void {
    const body = this.lastBody;
    if (!body || body.count === 0) return;
    if (this.selectable() && body.key) {
      const next = Math.min(body.count - 1, Math.max(0, this.selectedIndex[this.tab]! + by));
      this.selectedIndex[this.tab] = next;
      this.selectedKey[this.tab] = body.key(next);
    } else {
      const last = Math.max(0, body.count - this.rowsShown);
      this.scroll[this.tab] = Math.min(last, Math.max(0, this.scroll[this.tab]! + by));
    }
  }

  /** The header, the tabs and the open tab, in at most `area.height` lines. */
  render(area: Area): string[] {
    const { width, height, theme } = area;
    const header = this.header(area);
    const tabs = this.tabLines(area);
    const gap = height >= 18 ? [''] : [];
    const bodyHeight = Math.max(0, height - header.length - tabs.length - gap.length);
    const body = this.body({ ...area, height: bodyHeight });
    this.lastBody = body;
    let rows = Math.max(1, bodyHeight - body.head.length - body.foot.length);
    // Room for "1–20 of 500" when the rows don't all fit and nothing else goes underneath.
    if (body.count > rows && body.foot.length === 0 && rows > 1) rows -= 1;
    this.rowsShown = rows;
    const tab = this.tab;
    let first: number;
    let selected = -1;
    if (this.selectable() && body.key) {
      // Back on the selected row if it moved, or the one now in its place if it's gone.
      const key = this.selectedKey[tab];
      const found = key === undefined ? -1 : Array.from({ length: body.count }, (_, i) => i).find((i) => body.key?.(i) === key) ?? -1;
      selected = found >= 0 ? found : Math.min(this.selectedIndex[tab]!, Math.max(0, body.count - 1));
      this.selectedIndex[tab] = selected;
      if (body.count > 0) this.selectedKey[tab] = body.key(selected);
      first = Math.min(Math.max(this.scroll[tab]!, selected - rows + 1, 0), Math.max(0, selected));
    } else {
      first = Math.min(this.scroll[tab]!, Math.max(0, body.count - rows));
    }
    first = Math.max(0, Math.min(first, Math.max(0, body.count - rows)));
    this.scroll[tab] = first;
    const shown: string[] = [];
    for (let i = first; i < Math.min(body.count, first + rows); i += 1) shown.push(body.row(i, i === selected));
    const more = body.count > rows ? theme.dim(` ${first + 1}–${first + shown.length} of ${body.count}`) : undefined;
    const foot = more !== undefined && body.foot.length === 0 ? [more] : body.foot;
    const lines = [...header, ...tabs, ...gap, ...body.head, ...shown];
    // The foot at the bottom of the room, or right under the rows when the rows don't fill it.
    while (lines.length + foot.length < height && body.count > rows) lines.push('');
    return [...lines, ...foot].slice(0, height).map((line) => truncate(line, width));
  }

  /** The open tab, or why it has nothing to show. */
  private body(area: Area): TabBody {
    const { theme } = area;
    const detail = this.detail;
    if (this.tab === SUMMARY) return summaryTab(this.torrent, area, this.homedir);
    if (!detail) return linesBody([theme.dim(' Loading…')]);
    if (this.tab === TECHNICAL) return generalTab(detail, this.history(detail.infoHash), area, this.homedir);
    if (detail.pieceCount === undefined) {
      return message(area, `${SHOW_TABS[this.tab]}: available once its details arrive.`, 'Until then, only the summary and the general details have something to show.');
    }
    switch (this.tab) {
      case FILES:
        return filesTab(detail, this.fileSort, area);
      case PEERS:
        return peersTab(detail, this.peerSort, area);
      case TRACKERS:
        return trackersTab(detail, area);
      default:
        return piecesTab(detail, area);
    }
  }

  /** Name and status, progress, then what's going on now. */
  private header({ theme, width, now }: Area): string[] {
    const t = this.torrent;
    const status = stateText(t, theme, now);
    const name = theme.heading(displayName(t));
    const first = spread([` ${stateSymbol(t, theme)} ${truncate(name, Math.max(1, width - visibleWidth(status) - 6))}`], `${status} `, width);
    const f = fraction(t);
    let progress: string;
    if (f === undefined || t.size === undefined) {
      progress = theme.dim(' Size not known until its details arrive');
    } else {
      const amounts = `  ${formatSize(t.doneBytes)} of ${formatSize(t.size)}`;
      const pct = wholePercent(f).padStart(4);
      const barWidth = Math.max(8, width - 1 - pct.length - 1 - amounts.length);
      progress = ` ${theme.bar(f, barWidth, f >= 1 ? 'good' : 'download')} ${f >= 1 ? theme.good(pct) : theme.heading(pct)}${amounts}`;
    }
    const running = isRunning(t);
    const parts = [
      t.etaSeconds !== undefined && t.state === 'downloading' ? timeLeft(t.etaSeconds) : '',
      running && t.state !== 'seeding' && t.downloadSpeed > 0 ? theme.download(formatRate(t.downloadSpeed)) : '',
      t.peers && t.state === 'downloading' ? `connected to ${people(t.peers)}` : '',
      running && t.uploadSpeed > 0 ? theme.dim(`sharing ${formatRate(t.uploadSpeed)}`) : '',
    ].filter((p) => p !== '');
    return [first, progress, ` ${parts.join(' · ')}`];
  }

  /** The three tabs, and below them the pages of the technical details while one is open. */
  private tabLines({ theme, width }: Area): string[] {
    const d = this.detail;
    const trackers = d?.trackerList ? d.trackerList.length + (d.dht ? 1 : 0) + (d.pex ? 1 : 0) : d?.trackers?.length;
    const counts = [undefined, d?.files?.length, undefined, d?.peerList?.length, trackers, undefined];
    // The open tab is in brackets, so that it shows without color too.
    const tab = (name: string, open: boolean, n?: number): string => {
      const count = n === undefined ? '' : ` ${n}`;
      return open ? theme.heading(theme.download(`[${name}${count}]`)) : ` ${name}${theme.dim(count)} `;
    };
    const page = (i: number, count = true): string => tab(SHOW_TABS[i] as string, i === this.tab, count ? counts[i] : undefined);
    const technical = this.tab >= TECHNICAL;
    const fit = (options: string[]): string => options.find((o) => visibleWidth(o) <= width) ?? (options.at(-1) as string);
    const top = fit([
      ` ${page(SUMMARY)} ${page(FILES)} ${tab('Technical details', technical)}`,
      ` ${page(SUMMARY, false)}${page(FILES, false)}${tab('Technical', technical)}`,
    ]);
    if (!technical) return [top];
    const inside = SHOW_TABS.map((_, i) => i).slice(TECHNICAL);
    return [top, fit([`   ${inside.map((i) => page(i)).join(' ')}`, ` ${inside.map((i) => page(i, false)).join('')}`])];
  }

  /** What the status line shows when nothing else needs it: the selected file's full path, or the torrent's error. */
  statusText(theme: Theme, width: number): string | undefined {
    if (this.tab === FILES && this.detail?.files) {
      const files = sortedFiles(this.detail, this.fileSort);
      const file = files.find((f) => f.path === this.selectedKey[FILES]) ?? files[this.selectedIndex[FILES]!];
      if (file) return ` ${shortenPath(printable(file.path), Math.max(1, width - 1))}`;
    }
    const t = this.torrent;
    if (t.state === 'failed' && this.tab !== SUMMARY) return truncate(` ${theme.error(printable(problemText(problemWords(t, 'press p'))))}`, width);
    return undefined;
  }

  /** The key bar, from most to least important. */
  keys(): string[][] {
    const sort =
      this.tab === FILES ? [`s sort: ${FILE_SORTS[this.fileSort]?.label}`] : this.tab === PEERS ? [`s sort: ${PEER_SORTS[this.peerSort]?.label}`] : [];
    const pause = this.torrent.state === 'done' ? [] : [`p ${pauseOrResume(this.torrent)}`];
    if (this.tab === SUMMARY) {
      return [
        ['←→ tabs', '↑↓ choose', 'enter do it', '[ ] other torrents', '? keys', 'esc back'],
        ['←→ tabs', '↑↓ choose', 'enter do it', '? keys', 'esc back'],
        ['←→ tabs', '? keys', 'esc back'],
        ['? keys', 'esc back'],
      ];
    }
    const move = this.selectable() ? '↑↓ select' : '↑↓ scroll';
    return [
      ['←→ tabs', move, ...sort, '[ ] other torrents', ...pause, 'd remove', 'c recheck', '? keys', 'esc back'],
      ['←→ tabs', move, ...sort, '[ ] other torrents', '? keys', 'esc back'],
      ['←→ tabs', move, ...sort, '? keys', 'esc back'],
      ['←→ tabs', '? keys', 'esc back'],
      ['? keys', 'esc back'],
    ];
  }
}

/** Instead of the show view when the terminal is smaller than 40×12. */
export function tooSmall(width: number, height: number, theme: Theme): string[] {
  const lines = [theme.warning('Terminal too small'), `Make it at least ${MIN_SHOW_SIZE.width + 1}×${MIN_SHOW_SIZE.height}`, theme.dim('Esc: back to the list')];
  const top = Math.max(0, Math.floor((height - lines.length) / 2));
  const out = Array.from({ length: Math.min(height, top) }, () => '');
  for (const line of lines) {
    if (out.length >= height) break;
    const pad = Math.max(0, Math.floor((width - visibleWidth(line)) / 2));
    out.push(truncate(padEnd('', pad) + line, width));
  }
  return out;
}
