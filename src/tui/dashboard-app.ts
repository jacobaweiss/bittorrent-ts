import type { KeyInput } from '../dashboard';
import { ControlClient, NotRunningError } from '../control';
import type { DaemonInfo } from '../daemon';
import type { LogLine } from '../daemon-log';
import { errorMessage } from '../errors';
import { formatDuration, formatSpeed } from '../format';
import { displayName, torrentLabel } from '../list-view';
import { TorrentSummary } from '../summary';
import { padEnd, stripColor, truncate, visibleWidth } from '../text-width';
import { printable, Theme } from '../theme';
import { describeSettings } from '../torrent-manager';
import { statusCounts, totalSpeeds } from '../torrent-rows';
import { Key } from './keys';
import { LIST_HELP, ListView } from './list-view';
import { ProcessLike, restoreOnExit, Screen, TerminalOutput } from './screen';
import { loadUiState, saveUiState } from './ui-state';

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
  input: KeyInput;
  output: TerminalOutput;
  theme: Theme;
  /** Where to listen for signals, crashes and the exit. Default: `process`. */
  proc?: ProcessLike;
  /** Called after the terminal is restored on a crash. Default: report it and exit 1. */
  onCrash?(err: unknown): void;
  retryMs?: number;
  minRedrawMs?: number;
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
export async function runDashboard(options: DashboardOptions): Promise<DashboardResult> {
  const app = new DashboardApp(options, new ListView(await loadUiState(options.home)));
  const result = await app.run();
  await saveUiState(options.home, app.list.state);
  return result;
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
  private message: { text: string; until: number } | undefined;
  private showHelp = false;
  private screen: Screen | undefined;
  private quit: ((result: DashboardResult) => void) | undefined;

  constructor(
    private readonly options: DashboardOptions,
    readonly list: ListView,
  ) {}

  /** Takes over the terminal until the user leaves. */
  run(): Promise<DashboardResult> {
    const { options } = this;
    const screen = new Screen({
      input: options.input,
      output: options.output,
      render: (size) => this.render(size.width, size.height),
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
    // Once a second, for the uptime and the "Retry in" countdowns.
    const ticker = setInterval(() => screen.update(), 1000);
    return new Promise<DashboardResult>((resolve) => {
      this.quit = (result) => {
        clearInterval(ticker);
        feed.close();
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
    this.screen?.update();
  }

  torrents(list: TorrentSummary[]): void {
    this.torrentList = list;
    this.list.setTorrents(list);
    this.screen?.update();
  }

  warning(line: LogLine): void {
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
    if (this.showHelp) {
      this.showHelp = false;
      if (key === 'ctrl-c') this.leave();
      return;
    }
    if (key === '?' && !this.list.editing) {
      this.showHelp = true;
      return;
    }
    const action = this.list.handleKey(key);
    if (action?.type === 'quit') {
      this.leave();
    } else if (action?.type === 'open') {
      // The show view of one torrent goes here.
      const t = action.torrent;
      this.say(`Everything about ${torrentLabel(t, this.options.theme)}: bittorrent-ts show ${t.number}`);
    }
  }

  /** Shows `text` in the status line for 5 seconds. */
  private say(text: string): void {
    this.message = { text, until: Date.now() + 5000 };
  }

  /** One frame: at most `height` lines, none wider than `width`. */
  render(width: number, height: number, now = Date.now()): string[] {
    const { theme } = this.options;
    const status = this.statusLine(now);
    const keys = this.keyBar(width);
    const bodyHeight = Math.max(0, height - 3);
    const body = this.showHelp ? this.helpLines(bodyHeight) : this.list.render({ width, height: bodyHeight, theme, now });
    let lines = [this.header(width, now), ...body.slice(0, bodyHeight)];
    if (!this.isConnected && this.info) {
      // The last frame, dimmed, until the daemon is back.
      lines = lines.map((line) => theme.dim(stripColor(line)));
    }
    while (lines.length < height - 2) lines.push('');
    return [...lines, status, keys].slice(-height).map((line) => truncate(line, width));
  }

  private header(width: number, now: number): string {
    const { theme } = this.options;
    const version = this.version.replace(/^bittorrent-ts\s*/, '');
    const title = ` ${theme.heading('bittorrent-ts')}${version !== '' ? theme.dim(` ${printable(version)}`) : ''}`;
    const { down, up } = totalSpeeds(this.torrentList);
    const speeds = `${theme.download(`↓ ${formatSpeed(down)}`)}  ${theme.upload(`↑ ${formatSpeed(up)}`)}`;
    const counts = theme.dim(this.torrentList.length === 0 ? 'no torrents' : statusCounts(this.torrentList));
    const info = this.info;
    const uptime = info ? theme.dim(`up ${formatDuration(now - Date.parse(info.startedAt))}`) : '';
    const settings = info ? theme.dim(describeSettings(info.settings).slice(0, 2).join(' · ')) : '';
    const join = (...parts: string[]): string => parts.filter((p) => p !== '').join('   ');
    // From everything down to the speeds alone, which matter most.
    const candidates = [
      join(title, speeds, counts, uptime, settings),
      join(title, speeds, counts, uptime),
      join(title, speeds, counts),
      join(title, speeds),
      ` ${speeds}`,
    ];
    return candidates.find((c) => visibleWidth(c) <= width) ?? (candidates.at(-1) as string);
  }

  private statusLine(now: number): string {
    const { theme } = this.options;
    if (!this.isConnected) {
      const why = this.disconnectReason !== undefined ? ` ${printable(this.disconnectReason)}` : '';
      return ` ${theme.warning(this.info ? 'Disconnected — reconnecting…' : 'Connecting…')}${theme.dim(why)}`;
    }
    if (this.message && this.message.until > now) return ` ${this.message.text}`;
    const selected = this.list.selected();
    if (selected?.state === 'failed' && selected.error !== undefined) {
      return ` ${theme.error(`${displayName(selected)}: ${printable(selected.error)}`)}`;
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
    if (this.showHelp) return theme.dim(' Press any key to go back');
    const sets = this.list.keys().map((set) => ` ${set.join('  ')}`);
    return theme.dim(sets.find((s) => visibleWidth(s) <= width) ?? (sets.at(-1) as string));
  }

  private helpLines(height: number): string[] {
    const { theme } = this.options;
    const keyWidth = Math.max(...LIST_HELP.map(([key]) => visibleWidth(key)));
    const lines = [
      '',
      ` ${theme.heading('Keys')}`,
      '',
      ...LIST_HELP.map(([key, what]) => `   ${theme.download(padEnd(key, keyWidth))}  ${what}`),
      '',
      theme.dim('   The daemon keeps downloading and seeding after you leave. To stop it: bittorrent-ts daemon stop'),
    ];
    // Without the blank lines when that's what it takes to show every key.
    return lines.length <= height ? lines : lines.filter((line) => line !== '');
  }
}

function reportCrash(err: unknown): void {
  const detail = err instanceof Error && err.stack !== undefined ? err.stack : errorMessage(err);
  process.stderr.write(`Error: the dashboard crashed. Your torrents carry on in the background.\n${detail.split('\n').map(printable).join('\n')}\n`);
  process.exit(1);
}
