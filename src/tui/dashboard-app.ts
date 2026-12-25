import type { KeyInput } from '../dashboard';
import { ControlClient, NotRunningError, RemoteError } from '../control';
import { DaemonInfo, loadSettings, startDaemon, stopDaemon } from '../daemon';
import type { LogLine } from '../daemon-log';
import { errorMessage } from '../errors';
import { formatDuration, formatRate } from '../format';
import { displayName, torrentLabel } from '../list-view';
import { TorrentDetail, TorrentSummary } from '../summary';
import { padEnd, stripColor, truncate, visibleWidth } from '../text-width';
import { downloadsFolder } from '../paths';
import { printable, Theme } from '../theme';
import { describeSettings } from '../torrent-manager';
import { spread, totalSpeeds } from '../torrent-rows';
import { needsAttention, problemText, problemWords, stateCounts } from '../wording';
import { ACTION_HELP, Actions, Message } from './actions';
import { DetailFeed } from './detail-feed';
import { CursorAt, Dialog, overlay, wrapText } from './dialog';
import { Key, pasted } from './keys';
import { LIST_HELP, ListView } from './list-view';
import { openFolder } from './open-folder';
import { ProcessLike, restoreOnExit, Screen, TerminalOutput } from './screen';
import { PEER_FLAGS } from './show-tabs';
import { MIN_SHOW_SIZE, SHOW_HELP, SHOW_TABS, ShowView, tabNamed, tooSmall } from './show-view';
import { SettingsDialog } from './settings-dialog';
import { SpeedHistory } from './sparkline';
import { loadUiState, saveUiState, UiState } from './ui-state';

/** How often to try the daemon again after it went away. */
export const RECONNECT_MS = 1000;

interface FeedEvents {
  connected(info: DaemonInfo, version: string): void;
  torrents(list: TorrentSummary[]): void;
  warning(line: LogLine): void;
  /** `reason` when it's worth saying, such as a daemon of another version. */
  disconnected(reason?: string): void;
}

/**
 * The dashboard's connection to the daemon: its torrents once a second while
 * anything changes, and its warnings. When the daemon goes away, it tries
 * again every `retryMs` until it's back, and subscribes again.
 */
export class DaemonFeed {
  private client: ControlClient | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly home: string,
    private readonly events: FeedEvents,
    private readonly retryMs = RECONNECT_MS,
  ) {}

  start(): void {
    void this.connect();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.client?.close();
  }

  private retry(): void {
    if (!this.closed) this.timer = setTimeout(() => void this.connect(), this.retryMs);
  }

  private async connect(): Promise<void> {
    let client: ControlClient;
    try {
      client = await ControlClient.connect(this.home, { timeoutMs: 3000 });
    } catch (err) {
      this.events.disconnected(err instanceof NotRunningError ? undefined : errorMessage(err));
      this.retry();
      return;
    }
    if (this.closed) {
      client.close();
      return;
    }
    this.client = client;
    client.onClose(() => {
      if (this.client !== client || this.closed) return;
      this.client = undefined;
      this.events.disconnected();
      this.retry();
    });
    try {
      const info = await client.call<DaemonInfo>('status');
      this.events.connected(info, typeof client.info['version'] === 'string' ? client.info['version'] : '');
      await client.subscribe(
        ['torrents', 'log'],
        (event, data) => {
          if (event === 'torrents' && Array.isArray(data)) this.events.torrents(data as TorrentSummary[]);
          else if (event === 'log') this.events.warning(data as LogLine);
        },
        { level: 'warning' },
      );
    } catch {
      client.close(); // and try again, through onClose
    }
  }
}

export interface DashboardOptions {
  home: string;
  /** For the home directory, where Downloads is. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
  input: KeyInput;
  output: TerminalOutput;
  theme: Theme;
  /** Where to listen for signals, crashes and the exit. Default: `process`. */
  proc?: ProcessLike;
  /** Called after the terminal is restored on a crash. Default: report it and exit 1. */
  onCrash?(err: unknown): void;
  retryMs?: number;
  minRedrawMs?: number;
  /** Where paths typed into the add dialog start. Default: the current directory. */
  cwd?: string;
  /** Shows a folder in the file manager (`O`); false without a display. Default: `openFolder`. */
  openFolder?(dir: string, onError: (err: Error) => void): boolean;
  /** Restarts the daemon, for settings that need it. Default: `restartDaemon`. */
  restart?(home: string): Promise<void>;
}

/** Stops the daemon and starts it again, unless it couldn't start with the settings as they are. */
async function restartDaemon(home: string): Promise<void> {
  await loadSettings(home);
  await stopDaemon(home);
  await startDaemon(home);
}

export interface DashboardResult {
  /** The torrents as last seen. */
  torrents: TorrentSummary[];
  /** Set if a signal closed the dashboard rather than a key. */
  signal?: NodeJS.Signals;
}

/**
 * `bittorrent-ts dashboard`: a full-screen, live list of the daemon's
 * torrents. Resolves when the user leaves it, with the terminal as it was.
 * Leaving never stops the daemon.
 */
export async function runDashboard(options: DashboardOptions): Promise<DashboardResult & { firstTime: boolean }> {
  const state = await loadUiState(options.home);
  const app = new DashboardApp(options, new ListView(state), state.showTab);
  const result = await app.run();
  await app.restarting; // left meanwhile: not without the daemon it stopped
  await saveUiState(options.home, { ...app.uiState, toldHowToStop: true });
  return { ...result, firstTime: state.toldHowToStop !== true };
}

/**
 * Ties the screen, the list and the daemon together. The feed's events come
 * in as its methods; `render` draws a frame from what they said.
 */
export class DashboardApp implements FeedEvents {
  private torrentList: TorrentSummary[] = [];
  private info: DaemonInfo | undefined;
  private version = '';
  private isConnected = false;
  private disconnectReason: string | undefined;
  private lastWarning: LogLine | undefined;
  /** The result of the last action, shown for a few seconds. */
  private message: { text: Message; until: number } | undefined;
  private showHelp = false;
  /** The `?` overlay's page: the start, or every key. */
  private allKeys = false;
  /** Settles when a restart asked for in the settings is over. */
  restarting: Promise<void> | undefined;
  /** The first line of the `?` overlay shown, when it doesn't fit. */
  private helpScroll = 0;
  private helpOverflows = false;
  /** The open dialog, which gets every key. */
  private dialog: Dialog | undefined;
  /** Where the dialog wants the cursor, from the last drawing. */
  private cursorAt: CursorAt | undefined;
  private readonly actions: Actions;
  private screen: Screen | undefined;
  private quit: ((result: DashboardResult) => void) | undefined;
  /** The show view of one torrent, while it's open. */
  private show: ShowView | undefined;
  /** The show view's tab, for the next torrent opened. */
  private showTab: number;
  private detailFeed: DetailFeed | undefined;
  readonly history = new SpeedHistory();

  constructor(
    private readonly options: DashboardOptions,
    readonly list: ListView,
    showTab?: string,
  ) {
    this.showTab = tabNamed(showTab);
    this.actions = new Actions({
      home: options.home,
      theme: options.theme,
      cwd: options.cwd ?? process.cwd(),
      ...(options.env && { env: options.env }),
      torrents: () => this.torrentList,
      say: (message) => this.say(message),
      openDialog: (dialog) => {
        this.dialog = dialog;
      },
      forget: (infoHash) => {
        if (this.show?.infoHash === infoHash) this.closeShow();
      },
      openFolder: options.openFolder ?? openFolder,
      update: () => this.screen?.update(),
    });
  }

  /** The open dialog, if any. */
  get openDialog(): Dialog | undefined {
    return this.dialog;
  }

  /** What to remember for next time. */
  get uiState(): UiState {
    return { ...this.list.state, showTab: SHOW_TABS[this.show?.tab ?? this.showTab] as string };
  }

  /** The torrent whose show view is open. */
  get shown(): ShowView | undefined {
    return this.show;
  }

  /** Takes over the terminal until the user leaves. */
  run(): Promise<DashboardResult> {
    const { options } = this;
    const screen = new Screen({
      input: options.input,
      output: options.output,
      render: (size) => this.render(size.width, size.height),
      cursor: () => this.cursorAt,
      onKey: (key) => this.handleKey(key),
      ...(options.minRedrawMs !== undefined && { minRedrawMs: options.minRedrawMs }),
    });
    this.screen = screen;
    const stopListening = restoreOnExit(screen, {
      onSignal: (signal) => this.leave(signal),
      onCrash: options.onCrash ?? reportCrash,
      ...(options.proc && { proc: options.proc }),
    });
    const feed = new DaemonFeed(options.home, this, options.retryMs);
    this.detailFeed = new DetailFeed(options.home, {
      detail: (detail) => this.detail(detail),
      removed: (infoHash) => this.removed(infoHash),
    });
    // Once a second, for the uptime, the "Retry in" countdowns and the speed history.
    const ticker = setInterval(() => {
      this.history.record(this.torrentList);
      screen.update();
    }, 1000);
    return new Promise<DashboardResult>((resolve) => {
      this.quit = (result) => {
        clearInterval(ticker);
        feed.close();
        this.detailFeed?.close();
        stopListening();
        screen.close();
        resolve(result);
      };
      feed.start();
      screen.drawNow();
    });
  }

  connected(info: DaemonInfo, version: string): void {
    this.info = info;
    this.version = version;
    this.isConnected = true;
    this.disconnectReason = undefined;
    // Back after the daemon went away: follow the open torrent again.
    if (this.show) this.detailFeed?.open(this.show.infoHash);
    this.screen?.update();
  }

  torrents(list: TorrentSummary[]): void {
    this.torrentList = list;
    this.list.setTorrents(list);
    if (this.show) {
      const open = list.find((t) => t.infoHash === this.show?.infoHash);
      if (open) this.show.setSummary(open);
      else this.removed(this.show.infoHash);
    }
    this.screen?.update();
  }

  /** The open torrent's detail, from the daemon. */
  detail(detail: TorrentDetail): void {
    this.show?.setDetail(detail);
    this.screen?.update();
  }

  /** The open torrent was removed: back to the list, saying so. */
  removed(infoHash: string): void {
    const show = this.show;
    if (show?.infoHash !== infoHash) return;
    this.closeShow();
    this.say(`${torrentLabel(show.torrent, this.options.theme)} was removed.`);
    this.screen?.update();
  }

  warning(line: LogLine): void {
    if (line.technical) return;
    this.lastWarning = line;
    this.screen?.update();
  }

  disconnected(reason?: string): void {
    this.isConnected = false;
    this.disconnectReason = reason;
    this.screen?.update();
  }

  private leave(signal?: NodeJS.Signals): void {
    this.quit?.({ torrents: this.torrentList, ...(signal && { signal }) });
  }

  handleKey(key: Key): void {
    if (this.dialog) {
      this.dialog.handleKey(key);
      if (this.dialog.closed) this.dialog = undefined;
      return;
    }
    if (this.showHelp) {
      const scroll = HELP_SCROLL[key];
      if (scroll !== undefined && this.helpOverflows) {
        this.helpScroll = Math.max(0, this.helpScroll + scroll);
        return;
      }
      if (key === 'right' || key === 'left' || key === 'tab') {
        this.allKeys = key === 'tab' ? !this.allKeys : key === 'right';
        this.helpScroll = 0;
        return;
      }
      this.showHelp = false;
      if (key === 'ctrl-c') this.leave();
      return;
    }
    if (key === '?' && !this.list.editing) {
      this.showHelp = true;
      this.allKeys = false;
      this.helpScroll = 0;
      return;
    }
    if (key === ',' && !this.list.editing) {
      this.openSettings();
      return;
    }
    const paste = pasted(key);
    if (paste !== undefined) {
      // A link or a file dropped on the window, anywhere: what else could it be for?
      if (!this.list.editing) this.actions.paste(paste);
      return;
    }
    if (!this.list.editing && this.actions.handleKey(key, this.show ? this.show.torrent : this.list.selected())) return;
    if (this.show) {
      this.handleShowKey(this.show, key);
      return;
    }
    const action = this.list.handleKey(key);
    if (action?.type === 'quit') {
      this.leave();
    } else if (action?.type === 'open') {
      this.openShow(action.torrent);
    } else if (action?.type === 'add') {
      this.actions.add();
    }
  }

  private handleShowKey(show: ShowView, key: Key): void {
    const action = show.handleKey(key);
    switch (action?.type) {
      case 'back':
        this.closeShow();
        break;
      case 'quit':
        this.leave();
        break;
      case 'step': {
        // Through the list as it's shown: the same filter, search and order.
        const list = this.list.visible();
        const next = list[list.findIndex((t) => t.infoHash === show.infoHash) + action.by];
        if (next) {
          this.list.select(next.infoHash);
          this.openShow(next);
        } else {
          this.say(this.options.theme.dim(action.by > 0 ? 'That was the last torrent in the list.' : 'That was the first torrent in the list.'));
        }
        break;
      }
      case 'act':
        this.actions.handleKey(action.key, show.torrent);
        break;
      case 'recheck':
        void this.recheck(show.torrent);
        break;
      default:
        break;
    }
  }

  private openSettings(): void {
    const { home, env, restart = restartDaemon } = this.options;
    this.dialog = new SettingsDialog({
      home,
      defaultDir: downloadsFolder(env && { env }),
      running: async () => (await this.callDaemon<DaemonInfo>('status', {})).settings,
      restart: () => {
        const done = restart(home);
        this.restarting = done.catch(() => undefined);
        return done;
      },
      done: (message) => this.say(message),
      update: () => this.screen?.update(),
    });
  }

  private openShow(torrent: TorrentSummary): void {
    this.showTab = this.show?.tab ?? this.showTab;
    this.show = new ShowView(torrent, this.showTab, (infoHash) => this.history.of(infoHash));
    this.message = undefined;
    this.detailFeed?.open(torrent.infoHash);
  }

  /** Back to the list, with the selection and scroll it had. */
  private closeShow(): void {
    if (!this.show) return;
    this.showTab = this.show.tab;
    this.show = undefined;
    this.detailFeed?.close();
  }

  /** `c`: has the daemon hash every piece on disk again (Story 44's `recheck`). */
  private async recheck(t: TorrentSummary): Promise<void> {
    const { theme } = this.options;
    const label = torrentLabel(t, theme);
    try {
      await this.callDaemon('recheck', { id: t.infoHash });
      this.say(`Checking the files of ${label} again.`);
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'unknown-method') {
        this.say(theme.warning("Recheck isn't available in this version."));
      } else {
        this.say(theme.error(`Could not recheck ${displayName(t)}: ${printable(errorMessage(err))}`));
      }
    }
    this.screen?.update();
  }

  /** One request to the daemon, on a connection of its own. */
  private async callDaemon<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const client = await ControlClient.connect(this.options.home, { timeoutMs: 3000 });
    try {
      return await client.call<T>(method, params);
    } finally {
      client.close();
    }
  }

  /** Shows `text` in the status line for 5 seconds. */
  private say(text: Message): void {
    this.message = { text, until: Date.now() + 5000 };
  }

  /** One frame: at most `height` lines, none wider than `width`. */
  render(width: number, height: number, now = Date.now()): string[] {
    if (this.dialog?.closed) this.dialog = undefined; // closed by itself, once its work was done
    const lines = this.renderScreen(width, height, now);
    if (!this.dialog) {
      this.cursorAt = undefined;
      return lines;
    }
    const frame = overlay(lines, this.dialog, width, height, this.options.theme);
    this.cursorAt = frame.cursor;
    return frame.lines;
  }

  /** The frame under any dialog. */
  private renderScreen(width: number, height: number, now: number): string[] {
    const { theme } = this.options;
    if (this.show && !this.showHelp && (width < MIN_SHOW_SIZE.width || height < MIN_SHOW_SIZE.height)) {
      return tooSmall(width, height, theme);
    }
    let lines: string[];
    if (this.showHelp) {
      lines = [this.header(width), ...this.helpLines(width, Math.max(0, height - 3), now)];
    } else if (this.show) {
      lines = this.show.render({ width, height: Math.max(0, height - 2), theme, now });
    } else {
      lines = [this.header(width), ...this.list.render({ width, height: Math.max(0, height - 3), theme, now })];
    }
    const status = this.statusLine(width, now); // after the list, which may say it already
    const keys = this.keyBar(width); // after the `?` overlay, which says whether it scrolls
    lines = lines.slice(0, Math.max(0, height - 2));
    if (!this.isConnected && this.info) {
      // The last frame, dimmed, until the daemon is back.
      lines = lines.map((line) => theme.dim(stripColor(line)));
    }
    while (lines.length < height - 2) lines.push('');
    return [...lines, status, keys].slice(-height).map((line) => truncate(line, width));
  }

  /** What matters at a glance: how fast, and how many. The rest is at the end of `?`. */
  private header(width: number): string {
    const { theme } = this.options;
    const { down, up } = totalSpeeds(this.torrentList);
    const speeds = [theme.download(`↓ ${formatRate(down)}`), ...(up > 0 ? [theme.dim(`↑ ${formatRate(up)}`)] : [])].join('  ');
    const title = ` ${theme.heading('Downloads')}`;
    const counts = stateCounts(this.torrentList);
    const lefts = [...(counts === '' ? [] : [`${title}   ${theme.dim(counts)}`]), title, ''];
    return width < visibleWidth(speeds) + 3 ? ` ${speeds}` : spread(lefts, `${speeds} `, width);
  }

  /** For `?`: whether the daemon answers, the version, how long it has run, and the port peers really reach, which differs from the setting when that port was busy or 0 (Story 46). */
  private connectionLines(width: number, now: number): string[] {
    const info = this.info;
    const state = this.isConnected ? 'Connected to the background process.' : 'Not connected to the background process; trying again.';
    if (!info) return ['', this.options.theme.dim(`   ${state}`)];
    const settings = describeSettings({ ...info.settings, ...(info.port !== undefined && { port: info.port }) });
    return ['', ...wrapText(`${this.version.trim() === '' ? '' : `${/^bittorrent-ts/.test(this.version) ? '' : 'bittorrent-ts '}${printable(this.version)} · `}up ${formatDuration(now - Date.parse(info.startedAt))} · ${settings.slice(0, 2).join(' · ')}`, Math.max(10, width - 3), Infinity).map((line) => this.options.theme.dim(`   ${line}`)), this.options.theme.dim(`   ${state}`)];
  }

  private statusLine(width: number, now: number): string {
    const { theme } = this.options;
    if (!this.isConnected) {
      const why = this.disconnectReason !== undefined ? ` ${printable(this.disconnectReason)}` : '';
      return ` ${theme.warning(this.info ? 'Disconnected — reconnecting…' : 'Connecting…')}${theme.dim(why)}`;
    }
    if (this.message && this.message.until > now) {
      const { text } = this.message;
      return ` ${typeof text === 'string' ? text : text(width - 1)}`;
    }
    const about = this.show?.statusText(theme, width);
    if (about !== undefined) return about;
    const selected = this.show ? undefined : this.list.selected();
    if (selected && needsAttention(selected) && this.list.isCompact) {
      // What to do matters more than the name, which is on its row.
      const text = printable(problemText(problemWords(selected, 'press p')));
      const named = `${displayName(selected)}: ${text}`;
      return ` ${theme.error(visibleWidth(named) < width ? named : text)}`;
    }
    const warning = this.lastWarning;
    if (warning) {
      const about = warning.torrent !== undefined ? this.torrentList.find((t) => t.infoHash.startsWith(warning.torrent as string)) : undefined;
      const time = new Date(warning.time);
      const clock = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
      return ` ${theme.dim(clock)} ${theme.warning('warning:')} ${about ? `${theme.name(displayName(about))}: ` : ''}${printable(warning.message)}`;
    }
    return '';
  }

  /** As many of the keys as fit on one line. */
  private keyBar(width: number): string {
    const { theme } = this.options;
    if (this.showHelp) return theme.dim(` ${this.helpOverflows ? '↑↓ scroll · ' : ''}${this.allKeys ? '← back to the start' : '→ more keys'} · any other key closes`);
    const sets = (this.show ? this.show.keys() : this.list.keys()).map((set) => ` ${set.join('  ')}`);
    return theme.dim(sets.find((s) => visibleWidth(s) <= width) ?? (sets.at(-1) as string));
  }

  /** Help, in `height` lines: a first page with the keys used most and a few words explained, then every key; scrolled with ↑↓ when they don't fit. */
  private helpLines(width: number, height: number, now: number): string[] {
    const { theme } = this.options;
    const start = this.show ? SHOW_FIRST_KEYS : LIST_FIRST_KEYS;
    const all = this.show ? [...SHOW_HELP, ...ACTION_HELP, ...PEER_FLAGS] : [...LIST_HELP, ...ACTION_HELP];
    const keyWidth = Math.max(...(this.allKeys ? all : [...start, ...WORDS]).map(([key]) => visibleWidth(key)));
    // Long ones go on under their own column.
    const wrap = (text: string, indent: number): string[] => wrapText(text, Math.max(10, width - indent), Infinity);
    const entry = ([key, what]: readonly [string, string]): string[] =>
      wrap(what, keyWidth + 5).map((line, i) => `   ${theme.download(padEnd(i === 0 ? key : '', keyWidth))}  ${line}`);
    const section = (title: string, entries: ReadonlyArray<readonly [string, string]>): string[] => ['', ` ${theme.heading(title)}`, ...(this.allKeys ? [''] : []), ...entries.flatMap(entry)];
    let lines: string[];
    if (this.allKeys) {
      lines = [
        ...section('Keys', this.show ? SHOW_HELP : LIST_HELP),
        ...section(this.show ? 'Act on this torrent' : 'Act on the selected torrent', ACTION_HELP),
        ...(this.show ? section('Peer flags', PEER_FLAGS) : []),
      ];
    } else {
      lines = [...section('The keys you need', start), ...section('What do these words mean?', WORDS), ...this.connectionLines(width, now)];
    }
    // Without the blank lines when that's what it takes to show every key, and scrolled if even that isn't enough.
    if (lines.length > height) lines = lines.filter((line) => line !== '');
    this.helpOverflows = lines.length > height;
    if (!this.helpOverflows) return lines;
    const room = Math.max(1, height - 1);
    this.helpScroll = Math.min(this.helpScroll, lines.length - room);
    const below = lines.length - room - this.helpScroll;
    return [...lines.slice(this.helpScroll, this.helpScroll + room), theme.dim(below > 0 ? `   ↓ ${below} more` : '   (end)')];
  }
}

/** The first page of `?`. */
const LIST_FIRST_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['↑ ↓  Enter', 'Choose a torrent, and open it'],
  ['a', 'Add a torrent; or paste a link, or drop a file here'],
  ['p', 'Pause or resume it'],
  ['d', 'Remove it; asks first'],
  [',', 'Settings, such as where files go'],
  ['q', 'Leave; downloads carry on in the background'],
];

const SHOW_FIRST_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['← →', 'Its summary, files and technical details'],
  ['↑ ↓  Enter', 'On the summary: choose what to do, and do it'],
  ['p', 'Pause or resume it'],
  ['O', 'Open its folder'],
  [',', 'Settings, such as where files go'],
  ['Esc', 'Back to the list'],
];

const WORDS: ReadonlyArray<readonly [string, string]> = [
  ['Peers', 'The other people downloading or sharing the same torrent. Pieces of the files come from them, not from one server.'],
  ['Seeding', 'Sharing a finished download, so that others can get it too.'],
  ['Magnet link', 'A link that names a torrent. The rest is found through peers.'],
];

/** How the keys that scroll the `?` overlay move it, when it doesn't fit. */
const HELP_SCROLL: Record<string, number> = { up: -1, k: -1, down: 1, j: 1, pageup: -10, pagedown: 10 };

function reportCrash(err: unknown): void {
  const detail = err instanceof Error && err.stack !== undefined ? err.stack : errorMessage(err);
  process.stderr.write(`Error: the dashboard crashed. Your torrents carry on in the background.\n${detail.split('\n').map(printable).join('\n')}\n`);
  process.exit(1);
}
