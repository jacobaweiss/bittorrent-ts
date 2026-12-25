import { displayName, fraction } from '../list-view';
import { TorrentSummary } from '../summary';
import { truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import { pauseOrResume } from '../torrent-actions';
import { needsAttention } from '../wording';
import { renderCompact, renderFull, RowOptions, spread } from '../torrent-rows';
import { Key } from './keys';
import { marker } from './show-tabs';
import { UiState } from './ui-state';

/** The room a view draws in, and how. */
export interface Area {
  width: number;
  height: number;
  theme: Theme;
  now: number;
}

/** What a key asks of the dashboard, beyond changing the view itself. */
export type ViewAction = { type: 'quit' } | { type: 'add' } | { type: 'open'; torrent: TorrentSummary };

interface Filter {
  /** As saved in `ui.json`. */
  key: string;
  name: string;
  /** For narrow terminals. */
  short: string;
  /** Said when no torrent matches: "No torrents …". */
  none: string;
  match(t: TorrentSummary): boolean;
}

const isFinished = (t: TorrentSummary): boolean =>
  t.state === 'done' || t.state === 'seeding' || (t.state === 'queued' && t.queue?.kind === 'seed') || (t.state === 'paused' && fraction(t) === 1);

export const FILTERS: readonly Filter[] = [
  { key: 'All', name: 'All', short: 'All', none: '', match: () => true },
  // Including those that wait or try again by themselves, but not paused ones, which only All has.
  { key: 'Active', name: 'Active', short: 'Active', none: 'are active', match: (t) => t.state !== 'paused' && !isFinished(t) && !needsAttention(t) },
  { key: 'Finished', name: 'Finished', short: 'Done', none: 'are finished', match: isFinished },
  { key: 'Attention', name: 'Needs attention', short: 'Attention', none: 'need attention', match: needsAttention },
];

/** The filters before Story 52, as `ui.json` may still have them. */
const OLD_FILTERS: Record<string, string> = { Downloading: 'Active', Seeding: 'Finished', Done: 'Finished', Errors: 'Attention' };

/** With fewer torrents than this, everything is in view, and filters would only be in the way. */
export const MIN_TO_FILTER = 5;

interface Sort {
  key: string;
  label: string;
  /** In the order that's most useful first: names A to Z, but fastest first. */
  compare(a: TorrentSummary, b: TorrentSummary): number;
}

const by = (value: (t: TorrentSummary) => number) => (a: TorrentSummary, b: TorrentSummary) => value(a) - value(b);
const nameOf = (t: TorrentSummary): string => displayName(t).toLowerCase();

export const SORTS: readonly Sort[] = [
  { key: 'added', label: 'added', compare: by((t) => t.number) },
  { key: 'name', label: 'name', compare: (a, b) => nameOf(a).localeCompare(nameOf(b)) },
  { key: 'progress', label: 'progress', compare: by((t) => -(fraction(t) ?? 0)) },
  { key: 'down', label: '↓ speed', compare: by((t) => -t.downloadSpeed) },
  { key: 'up', label: '↑ speed', compare: by((t) => -t.uploadSpeed) },
  { key: 'ratio', label: 'amount shared', compare: by((t) => -(t.size ? t.uploadedBytes / t.size : 0)) },
  { key: 'eta', label: 'time left', compare: by((t) => t.etaSeconds ?? Number.MAX_SAFE_INTEGER) },
];

/** Every key of the list, for the `?` overlay. */
export const LIST_HELP: ReadonlyArray<[string, string]> = [
  ['↑ ↓  j k', 'Select a torrent'],
  ['PgUp PgDn', 'Select a page up or down'],
  ['g G  Home End', 'Select the first or the last'],
  ['Enter  l', 'Open it: how it is going, its files, technical details'],
  ['Tab  1-4', `Show all, active, finished, or needing attention (with ${MIN_TO_FILTER} or more)`],
  ['s  S', 'Change the order (name, speed, time left); S reverses it'],
  ['/', 'Find torrents by name (Esc clears)'],
  [',', 'Settings: where files go, limits, and technical ones'],
  ['?', 'Help'],
  ['q  Ctrl+C', 'Leave the dashboard; downloads carry on in the background'],
];

/** The list of torrents: filter tabs, then a table, scrolled to keep the selection in view. */
export class ListView {
  private torrents: readonly TorrentSummary[] = [];
  private filter = 0;
  private sort = 0;
  private reverse = false;
  /** The selection follows its torrent through re-sorting; the index is used when it's gone. */
  private selectedHash: string | undefined;
  private selectedIndex = 0;
  private scroll = 0;
  /** Torrents in the last drawing; PgUp and PgDn move one less. */
  private rowsShown = 10;
  private compact = false;
  private search = '';
  private searching = false;
  /** The "Add another torrent" line below the list: whether it was drawn, and whether it's selected instead of a torrent. */
  private addShown = false;
  private onAdd = false;
  /** Whether the daemon has sent the list yet. */
  private loaded = false;

  constructor(state: UiState = {}) {
    this.filter = Math.max(0, FILTERS.findIndex((f) => f.key === (Object.hasOwn(OLD_FILTERS, state.filter ?? '') ? OLD_FILTERS[state.filter ?? ''] : state.filter)));
    this.sort = Math.max(0, SORTS.findIndex((s) => s.key === state.sort));
    this.reverse = state.reverse === true;
    this.selectedHash = state.selected;
  }

  /** What to remember for next time. The name search isn't: torrents hidden by a forgotten search would look lost. */
  get state(): UiState {
    return {
      filter: (FILTERS[this.filter] as Filter).key,
      sort: (SORTS[this.sort] as Sort).key,
      reverse: this.reverse,
      ...(this.selectedHash !== undefined && { selected: this.selectedHash }),
    };
  }

  get sortLabel(): string {
    return `${(SORTS[this.sort] as Sort).label}${this.reverse ? ', reversed' : ''}`;
  }

  setTorrents(torrents: readonly TorrentSummary[]): void {
    this.torrents = torrents;
    this.loaded = true;
    this.followSelection();
  }

  /** Whether the filters are shown, and used. */
  private get filtering(): boolean {
    return this.torrents.length >= MIN_TO_FILTER;
  }

  /** Everything while the filters are hidden: a torrent must not be hidden by something that doesn't show. */
  private get activeFilter(): Filter {
    return FILTERS[this.filtering ? this.filter : 0] as Filter;
  }

  /** Whether the last drawing had one line per torrent, with problems only in short. */
  get isCompact(): boolean {
    return this.compact;
  }

  /** The torrents shown, in order. */
  visible(): TorrentSummary[] {
    const filter = this.activeFilter;
    const search = this.search.toLowerCase();
    const sort = SORTS[this.sort] as Sort;
    return this.torrents
      .filter((t) => filter.match(t) && (search === '' || nameOf(t).includes(search)))
      .sort((a, b) => (this.reverse ? -1 : 1) * sort.compare(a, b) || a.number - b.number);
  }

  /** The selected torrent; none while "Add another torrent" is selected. */
  selected(): TorrentSummary | undefined {
    if (this.onAdd) return undefined;
    return this.visible().find((t) => t.infoHash === this.selectedHash);
  }

  /** Selects `infoHash`, as the show view's `[` and `]` do, so that going back finds it selected. */
  select(infoHash: string): void {
    this.onAdd = false;
    this.selectedHash = infoHash;
    this.followSelection();
  }

  /** Whether keys go to the name search. */
  get editing(): boolean {
    return this.searching;
  }

  handleKey(key: Key): ViewAction | undefined {
    if (this.searching && this.editSearch(key)) {
      this.onAdd = false;
      this.followSelection();
      return undefined;
    }
    switch (key) {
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
      case 'tab':
        this.setFilter((this.filter + 1) % FILTERS.length);
        break;
      case 'shift-tab':
        this.setFilter((this.filter + FILTERS.length - 1) % FILTERS.length);
        break;
      case 's':
        this.sort = (this.sort + 1) % SORTS.length;
        break;
      case 'S':
        this.reverse = !this.reverse;
        break;
      case '/':
        this.searching = true;
        break;
      case 'enter':
      case 'l': {
        if (this.onAdd) return { type: 'add' };
        const torrent = this.selected();
        if (torrent) return { type: 'open', torrent };
        return this.loaded && this.torrents.length === 0 ? { type: 'add' } : undefined;
      }
      case 'escape':
        this.search = ''; // and never leaves: it's what goes back from everywhere else
        break;
      case 'q':
      case 'ctrl-c':
        return { type: 'quit' };
      default:
        if (/^[1-4]$/.test(key)) this.setFilter(Number(key) - 1);
        break;
    }
    this.followSelection();
    return undefined;
  }

  /** Keys while typing a name to find. Returns false for keys that do what they always do (arrows, Ctrl+C). */
  private editSearch(key: Key): boolean {
    switch (key) {
      case 'enter':
        this.searching = false;
        return true;
      case 'escape':
        this.searching = false;
        this.search = '';
        return true;
      case 'backspace':
        this.search = [...this.search].slice(0, -1).join('');
        return true;
      case 'ctrl-u':
        this.search = '';
        return true;
      default:
        if ([...key].length === 1) {
          this.search += key;
          return true;
        }
        return false;
    }
  }

  private setFilter(index: number): void {
    if (!this.filtering) return;
    this.filter = index;
    this.onAdd = false;
    this.scroll = 0;
    this.selectedIndex = 0; // if the selected torrent isn't in this tab: the first one
  }

  private move(by: number): void {
    const list = this.visible();
    if (this.onAdd) {
      // Up from below the list: its last torrent.
      if (by >= 0) return;
      this.onAdd = false;
      if (by === -1) by = Infinity;
    } else if (by === 1 && this.addShown && (list.length === 0 || list.at(-1)?.infoHash === this.selectedHash)) {
      this.onAdd = true;
      return;
    }
    if (list.length === 0) return;
    const current = Math.max(0, list.findIndex((t) => t.infoHash === this.selectedHash));
    const next = Math.min(list.length - 1, Math.max(0, current + by));
    this.selectedHash = (list[next] as TorrentSummary).infoHash;
    this.selectedIndex = next;
  }

  /** Keeps the selection on its torrent, or on the one now in its place if it's gone. */
  private followSelection(): void {
    const list = this.visible();
    const index = list.findIndex((t) => t.infoHash === this.selectedHash);
    if (index >= 0) {
      this.selectedIndex = index;
    } else if (list.length > 0 && (this.loaded || this.selectedHash === undefined)) {
      this.selectedIndex = Math.min(this.selectedIndex, list.length - 1);
      this.selectedHash = (list[this.selectedIndex] as TorrentSummary).infoHash;
    }
  }

  /** The key bar, from most to least important; the dashboard shows as many as fit. */
  keys(): string[][] {
    if (this.searching) return [['type a name', 'enter done', 'esc clear']];
    if (this.loaded && this.torrents.length === 0) return [['enter add', ', settings', '? keys', 'q quit']];
    const selected = this.selected();
    const pause = selected && selected.state !== 'done' ? [`p ${pauseOrResume(selected)}`] : [];
    const act = selected ? ['enter open', ...pause, 'a add', 'd remove'] : this.onAdd ? ['enter add a torrent'] : ['a add'];
    const filter = this.filtering ? ['tab filter'] : [];
    return [
      ['↑↓ select', ...act, ...filter, `s sort: ${this.sortLabel}`, '/ find', ', settings', '? keys', 'q quit'],
      ['↑↓ select', ...act, ...filter, `s sort: ${this.sortLabel}`, '/ find', '? keys', 'q quit'],
      ['↑↓ select', ...act, ...filter, '/ find', '? keys', 'q quit'],
      ['↑↓ select', ...act, '/ find', '? keys', 'q quit'],
      ['↑↓ select', ...(selected ? act.slice(0, -1) : act), '? keys', 'q quit'],
      ['↑↓ select', ...filter, '/ find', '? keys', 'q quit'],
      ['? keys', 'q quit'],
    ];
  }

  /** The tabs line and the table, in at most `area.height` lines. */
  render(area: Area): string[] {
    const { theme, width, height } = area;
    const list = this.visible();
    const showTabs = this.filtering || this.searching || this.search !== '';
    let gap = height >= 16 ? [''] : [];
    const below = height - (showTabs ? 1 : 0) - gap.length;
    this.addShown = this.loaded && this.torrents.length > 0 && below >= 4;
    if (!this.addShown) this.onAdd = false;
    const add = this.addShown ? [` ${marker(this.onAdd, theme)} ${this.onAdd ? theme.heading('+ Add another torrent') : theme.dim('+ Add another torrent')}`] : [];
    const room = Math.max(0, below - add.length);
    const isSelected = (t: TorrentSummary): boolean => !this.onAdd && t.infoHash === this.selectedHash;
    this.compact = false;
    const options = { theme, width, now: area.now };
    let body: string[];
    let addGap = add.length > 0 ? [''] : [];
    if (!this.loaded) {
      body = [theme.dim(' Loading…')];
    } else if (list.length === 0) {
      body = this.emptyMessage(theme);
    } else if (list.length * 3 - 1 <= room + gap.length && width >= 50 && (body = this.fullRows(list, options, isSelected)).length <= room + gap.length) {
      // Everything about each torrent matters more than the blank lines around them.
      if (body.length + addGap.length > room) addGap = [];
      if (body.length > room) gap = [];
      this.scroll = 0;
      this.rowsShown = list.length;
    } else {
      this.compact = true;
      addGap = [];
      const rows = Math.max(1, room);
      this.rowsShown = Math.min(rows, list.length);
      const selected = Math.max(0, list.findIndex((t) => t.infoHash === this.selectedHash));
      this.scroll = Math.min(Math.max(this.scroll, selected - rows + 1, 0), selected, Math.max(0, list.length - rows));
      body = list.slice(this.scroll, this.scroll + rows).map((t) => renderCompact(t, options, isSelected(t)));
    }
    return [...(showTabs ? [this.renderTabs(area, list.length)] : []), ...gap, ...body, ...addGap, ...add].slice(0, height).map((line) => truncate(line, width));
  }

  private fullRows(list: readonly TorrentSummary[], options: RowOptions, isSelected: (t: TorrentSummary) => boolean): string[] {
    return list.flatMap((t, i) => [...(i > 0 ? [''] : []), ...renderFull(t, options, isSelected(t))]);
  }

  private renderTabs({ theme, width }: Area, shown: number): string {
    const counts = FILTERS.map((f) => this.torrents.filter((t) => f.match(t)).length);
    const tab = (name: string, i: number): string =>
      i === this.filter ? theme.heading(theme.download(`[${name} ${counts[i]}]`)) : ` ${name} ${theme.dim(String(counts[i]))} `;
    // The selected tab is in brackets, so that it shows without color too.
    const search = printable(this.search);
    const right = [
      this.searching ? `${theme.download('Find:')} ${search}▏` : search !== '' ? `${theme.download('Find:')} "${search}"` : '',
      shown > this.rowsShown ? theme.dim(`${this.scroll + 1}–${this.scroll + this.rowsShown} of ${shown}`) : '',
    ]
      .filter((s) => s !== '')
      .join('  ');
    const lefts = [
      ` ${FILTERS.map((f, i) => tab(f.name, i)).join(' ')}`.trimEnd(),
      ` ${FILTERS.map((f, i) => tab(f.short, i)).join('')}`.trimEnd(),
      ` ${tab((FILTERS[this.filter] as Filter).name, this.filter)} ${theme.dim('tab: next')}`,
    ];
    if (!this.filtering) return ` ${right}`;
    if (right === '') return lefts.find((l) => visibleWidth(l) <= width) ?? (lefts.at(-1) as string);
    return spread(lefts, `${right} `, width);
  }

  private emptyMessage(theme: Theme): string[] {
    if (this.torrents.length === 0) {
      return [
        '',
        `  ${theme.heading('Nothing here yet. To download something:')}`,
        '',
        `  Paste a magnet link, or drop a .torrent file on this window.`,
        '',
        `  Or press ${theme.download('Enter')} to type one in.`,
      ];
    }
    const filter = this.activeFilter;
    const parts = [
      ...(filter.none !== '' ? [`No torrents ${filter.none}`] : []),
      ...(this.search !== '' ? [`${filter.none !== '' ? 'with' : 'No torrent has'} "${printable(this.search)}" in the name`] : []),
    ];
    return ['', `  ${parts.join(' ')}.`, '', theme.dim(`  ${this.search !== '' ? 'Esc clears the search. ' : ''}${this.filtering ? 'Tab shows the others.' : ''}`.trimEnd())];
  }

}
