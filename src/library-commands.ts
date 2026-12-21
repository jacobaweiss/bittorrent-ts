import * as os from 'os';
import * as path from 'path';
import { ControlClient, NotRunningError } from './control';
import { Command, CommandContext, CommandUsageError, EXIT } from './command-types';
import { DaemonInfo, loadSettings, startDaemon } from './daemon';
import { DaemonLog } from './daemon-log';
import { validateFilePaths } from './file-layout';
import { formatBytes } from './format';
import { acquireLock, describeLookupError, findEntry, LibraryStore, Lock } from './library';
import { displayPath, listTotals, plainList, renderList, renderShow, torrentLabel } from './list-view';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { statePaths } from './paths';
import { TorrentDetail, TorrentSummary } from './summary';
import { printable } from './theme';
import { parseTorrentFile } from './torrent';
import { AddRequest, DaemonSettings, DEFAULT_SETTINGS, RemoveResult, TorrentManager } from './torrent-manager';

/** What the running daemon says about itself, or undefined if none is running. */
export async function daemonInfo(home: string): Promise<DaemonInfo | undefined> {
  let client: ControlClient;
  try {
    client = await ControlClient.connect(home, { timeoutMs: 3000 });
  } catch (err) {
    if (err instanceof NotRunningError) return undefined;
    throw err;
  }
  try {
    return await client.call<DaemonInfo>('status');
  } finally {
    client.close();
  }
}

/** The daemon's settings in a few words each. */
export function describeDaemonSettings(settings: DaemonSettings): string[] {
  const onOff = (on: boolean): string => (on ? 'on' : 'off');
  const limit = settings.uploadLimit === undefined ? 'none' : settings.uploadLimit === 0 ? 'no uploads' : `${settings.uploadLimit} KiB/s`;
  return [
    `Port ${settings.port === 0 ? 'any' : settings.port}`,
    `DHT ${onOff(settings.dht)}`,
    `UDP ${onOff(settings.udp)}`,
    `Port mapping ${onOff(settings.mapPort)}`,
    `Upload limit ${limit}`,
  ];
}

// ---------------------------------------------------------------------------
// Commands work the same with or without a daemon: through its socket while
// it runs, and on the library file while it doesn't.

interface Backend {
  /** Whether the daemon is running: whether anything is downloading. */
  readonly live: boolean;
  list(): Promise<TorrentSummary[]>;
  detail(infoHash: string): Promise<TorrentDetail>;
  add(request: AddRequest): Promise<{ summary: TorrentSummary; existed: boolean }>;
  pause(infoHash: string): Promise<TorrentSummary>;
  resume(infoHash: string): Promise<TorrentSummary>;
  files(infoHash: string): Promise<{ files: number; bytes: number; outputPath?: string }>;
  remove(infoHash: string, deleteFiles: boolean): Promise<RemoveResult>;
  close(): Promise<void>;
}

function remoteBackend(client: ControlClient): Backend {
  return {
    live: true,
    list: () => client.call('list'),
    detail: (infoHash) => client.call('get', { id: infoHash }),
    add: (request) => client.call('add', { ...request }, 30_000),
    pause: (infoHash) => client.call('pause', { id: infoHash }, 30_000),
    resume: (infoHash) => client.call('resume', { id: infoHash }),
    files: (infoHash) => client.call('files', { id: infoHash }),
    remove: (infoHash, deleteFiles) => client.call('remove', { id: infoHash, deleteFiles }, 60_000),
    close: async () => client.close(),
  };
}

async function offlineBackend(ctx: CommandContext, lock: Lock | undefined): Promise<Backend> {
  const store = new LibraryStore(ctx.home);
  let library;
  try {
    const loaded = await store.load();
    library = loaded.library;
    loaded.warnings.forEach((w) => ctx.err(`${ctx.errTheme.warning('Warning:')} ${w}`));
  } catch (err) {
    await lock?.release();
    throw err;
  }
  const manager = new TorrentManager({
    store,
    library,
    settings: DEFAULT_SETTINGS,
    log: new DaemonLog(statePaths(ctx.home).log),
    offline: true,
  });
  const changing = (): void => {
    if (!lock) throw new Error('The library is open read-only'); // a bug, not the user's doing
  };
  return {
    live: false,
    list: async () => manager.list(),
    detail: (infoHash) => manager.detail(infoHash),
    add: (request) => (changing(), manager.add(request)),
    pause: (infoHash) => (changing(), manager.pause(infoHash)),
    resume: (infoHash) => (changing(), manager.resume(infoHash)),
    files: (infoHash) => manager.filesOf(infoHash),
    remove: (infoHash, deleteFiles) => (changing(), manager.remove(infoHash, deleteFiles)),
    close: async () => {
      await manager.flush();
      await lock?.release();
    },
  };
}

async function connect(home: string): Promise<ControlClient | undefined> {
  try {
    return await ControlClient.connect(home, { timeoutMs: 3000 });
  } catch (err) {
    if (err instanceof NotRunningError) return undefined;
    throw err;
  }
}

/** The daemon if it runs, otherwise the library file, locked if `write`. */
async function openBackend(ctx: CommandContext, write: boolean): Promise<Backend> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const client = await connect(ctx.home);
    if (client) return remoteBackend(client);
    if (!write) return offlineBackend(ctx, undefined);
    const lock = await acquireLock(ctx.home);
    if ('release' in lock) return offlineBackend(ctx, lock);
    // A daemon starting, or another command for a moment.
    if (Date.now() > deadline) {
      throw new Error(`Another bittorrent-ts process (PID ${lock.heldBy}) is using the library; try again`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Starts the daemon if `backend` is the library file, and returns one that talks to it. */
async function ensureDaemon(ctx: CommandContext, backend: Backend): Promise<Backend> {
  if (backend.live) return backend;
  await backend.close();
  if (ctx.values['no-start'] === true) throw new NotRunningError(ctx.home);
  await startDaemon(ctx.home);
  if (ctx.values['json'] !== true) ctx.out(ctx.theme.dim('Started the daemon in the background.'));
  const client = await connect(ctx.home);
  if (!client) throw new NotRunningError(ctx.home);
  return remoteBackend(client);
}

async function withBackend<T>(ctx: CommandContext, write: boolean, use: (backend: Backend) => Promise<T>): Promise<T> {
  const backend = await openBackend(ctx, write);
  try {
    return await use(backend);
  } finally {
    await backend.close();
  }
}

/** Finds every torrent `ids` names, or explains which one isn't there. All or nothing. */
function resolveIds(ctx: CommandContext, list: TorrentSummary[], ids: string[]): TorrentSummary[] {
  const found: TorrentSummary[] = [];
  for (const id of ids) {
    const lookup = findEntry({ torrents: list }, id);
    if (!('found' in lookup)) {
      const hint = lookup.error === 'ambiguous' ? `: ${lookup.matches.map((t) => `#${t.number} ${t.infoHash.slice(0, 8)}`).join(', ')}` : '';
      throw new CommandUsageError(`${describeLookupError(id, lookup)}${hint}`);
    }
    if (!found.includes(lookup.found)) found.push(lookup.found);
  }
  return found;
}

/** `<torrent>...` or `--all`. */
function targets(ctx: CommandContext, list: TorrentSummary[]): TorrentSummary[] {
  const all = ctx.values['all'] === true;
  if (all && ctx.positionals.length > 0) throw new CommandUsageError('Give torrents or --all, not both');
  if (all) return list;
  if (ctx.positionals.length === 0) throw new CommandUsageError('Say which torrents: their numbers from "list", the start of their info hash, or --all');
  return resolveIds(ctx, list, ctx.positionals);
}

const noTorrentsYet = (ctx: CommandContext): string =>
  `No torrents yet. Add one with: ${ctx.theme.download('bittorrent-ts add <torrent-file|magnet-link>')}`;

const notRunningNote = (ctx: CommandContext): string =>
  ctx.theme.warning("The daemon isn't running, so nothing is downloading. ") + `Start it with: ${ctx.theme.download('bittorrent-ts daemon start')}`;

function width(ctx: CommandContext): number {
  return Math.max(40, ctx.io.stdout.columns ?? 100);
}

/** Asks a yes/no question on the terminal; no unless the answer starts with y. */
function confirm(ctx: CommandContext, question: string): Promise<boolean> {
  const input = ctx.io.stdin;
  if (!input) return Promise.resolve(false);
  ctx.io.stdout.write(`${question} [y/N] `);
  return new Promise((resolve) => {
    let answer = '';
    const onData = (data: string | Buffer): void => {
      answer += data.toString();
      if (!answer.includes('\n') && !answer.includes('\r')) return;
      input.off('data', onData);
      input.pause();
      resolve(/^\s*y/i.test(answer));
    };
    input.on('data', onData);
    input.resume();
  });
}

const COMMON = `  --home <dir>         Use this state directory instead of the usual one
                       (also: set BITTORRENT_TS_HOME)
  --no-color           Don't use color (also: set NO_COLOR)
  -h, --help           Show this help`;

const addCommand: Command = {
  name: 'add',
  summary: ['add <torrent>...', 'Add torrents and download them in the background'],
  usage: `Usage: bittorrent-ts add <torrent-file|magnet-link>... [options]

Add torrents to your library. They download in the background, and carry on
after you close the terminal; "bittorrent-ts list" shows how they're doing.
The daemon is started if it isn't running.

Options:
  -o, --out <dir>      Save into this directory (default: the current one, or
                       "downloadDir" in config.json)
  --paused             Add without starting
  --seed               Keep uploading after the download ends
  --no-start           Don't start the daemon; fail if it isn't running
${COMMON}
`,
  options: { out: { type: 'string', short: 'o' }, paused: { type: 'boolean' }, seed: { type: 'boolean' }, 'no-start': { type: 'boolean' } },
  async run(ctx) {
    const { theme, cwd } = ctx;
    if (ctx.positionals.length === 0) throw new CommandUsageError('Say what to add: a .torrent file or a magnet link');
    const out = ctx.values['out'];
    if (out === '') throw new CommandUsageError('--out must not be empty');
    let outputDir: string;
    if (typeof out === 'string') {
      outputDir = path.resolve(cwd, out);
    } else {
      outputDir = (await loadSettings(ctx.home).catch(() => DEFAULT_SETTINGS)).downloadDir ?? cwd;
    }
    // Check every source first, so that a typo doesn't start the daemon.
    let failed = false;
    const sources: string[] = [];
    for (const source of ctx.positionals) {
      try {
        if (isMagnetLink(source)) {
          parseMagnetLink(source);
          sources.push(source);
        } else {
          const file = path.resolve(cwd, source);
          const torrent = await parseTorrentFile(file).catch((err: unknown) => {
            const code = (err as { code?: unknown }).code;
            throw new Error(`Could not load torrent file "${source}": ${code === 'ENOENT' ? 'file not found' : err instanceof Error ? err.message : String(err)}`);
          });
          if (torrent.isMultiFile) validateFilePaths(torrent.files);
          sources.push(file);
        }
      } catch (err) {
        failed = true;
        ctx.err(`${ctx.errTheme.error('Error:')} ${printable(err instanceof Error ? err.message : String(err))}`);
      }
    }
    if (sources.length === 0) return EXIT.failed;
    const paused = ctx.values['paused'] === true;
    let backend = await openBackend(ctx, true);
    try {
      if (!paused) backend = await ensureDaemon(ctx, backend);
      let added = 0;
      for (const source of sources) {
        try {
          const { summary, existed } = await backend.add({ source, outputDir, paused, seed: ctx.values['seed'] === true });
          if (existed) {
            ctx.out(`Already in the library: ${torrentLabel(summary, theme)}`);
            continue;
          }
          added += 1;
          const where = summary.outputPath !== undefined ? `saving to ${displayPath(summary.outputPath)}` : `saving into ${displayPath(summary.outputDir + path.sep)}`;
          ctx.out(`${theme.good('Added')} ${torrentLabel(summary, theme)}${paused ? theme.dim(' (paused)') : ''}, ${where}`);
        } catch (err) {
          failed = true;
          ctx.err(`${ctx.errTheme.error('Error:')} ${printable(err instanceof Error ? err.message : String(err))}`);
        }
      }
      if (added > 0 && ctx.io.stdout.isTTY) {
        ctx.out(theme.dim(paused ? 'Start with: bittorrent-ts resume <number>' : "See how it's going with: bittorrent-ts list"));
      }
    } finally {
      await backend.close();
    }
    return failed ? EXIT.failed : EXIT.ok;
  },
};

const listCommand: Command = {
  name: 'list',
  aliases: ['ls'],
  summary: ['list', "List your torrents and how they're doing (also: ls)"],
  usage: `Usage: bittorrent-ts list [options]

List the torrents in your library: how far along each one is, and how fast
it's going. The number in the first column names it in other commands.

Options:
  --json               Print the list as JSON
${COMMON}
`,
  options: { json: { type: 'boolean' } },
  async run(ctx) {
    if (ctx.positionals.length > 0) throw new CommandUsageError(`"list" takes no arguments; to see one torrent, use: bittorrent-ts show ${ctx.positionals[0]}`);
    return withBackend(ctx, false, async (backend) => {
      const list = await backend.list();
      if (ctx.values['json'] === true) {
        ctx.out(JSON.stringify(list, null, 2));
        return EXIT.ok;
      }
      if (!ctx.io.stdout.isTTY) {
        plainList(list).forEach((line) => ctx.out(line));
        return EXIT.ok;
      }
      printTable(ctx, list, backend.live);
      return EXIT.ok;
    });
  },
};

/** The table, its totals, and a note if torrents wait for the daemon. */
function printTable(ctx: CommandContext, list: TorrentSummary[], live: boolean): void {
  if (list.length === 0) {
    ctx.out(noTorrentsYet(ctx));
    return;
  }
  renderList(list, { theme: ctx.theme, width: width(ctx) }).forEach((line) => ctx.out(line));
  ctx.out();
  ctx.out(listTotals(list, ctx.theme));
  if (!live && list.some((t) => t.state === 'stopped')) ctx.out(notRunningNote(ctx));
}

/**
 * Plain `bittorrent-ts` in a terminal: your torrents, and what to do next.
 * Not listed among the commands; `main()` runs it when given no torrent.
 */
export const homeCommand: Command = {
  name: '',
  summary: ['', ''],
  usage: '',
  options: {},
  async run(ctx) {
    const { theme } = ctx;
    return withBackend(ctx, false, async (backend) => {
      const list = await backend.list();
      if (list.length === 0) {
        ctx.out(`${theme.heading('bittorrent-ts')}: no torrents yet.`);
        ctx.out();
        ctx.out(`  Download in the background:  ${theme.download('bittorrent-ts add <torrent-file|magnet-link>')}`);
        ctx.out(`  Or right here, until done:   ${theme.download('bittorrent-ts <torrent-file|magnet-link>')}`);
        ctx.out();
        ctx.out(theme.dim('Torrents you add show up here when you run bittorrent-ts. More: bittorrent-ts --help'));
        return EXIT.ok;
      }
      printTable(ctx, list, backend.live);
      ctx.out(theme.dim('Details: bittorrent-ts show <#> · Add: bittorrent-ts add <torrent> · More: bittorrent-ts --help'));
      return EXIT.ok;
    });
  },
};

const showCommand: Command = {
  name: 'show',
  summary: ['show <torrent>', 'Show everything about one torrent'],
  usage: `Usage: bittorrent-ts show <torrent> [options]

Show everything about one torrent: where it's saved, how far along it is,
its files and trackers. <torrent> is its number from "list", or the start
of its info hash.

Options:
  --json               Print it as JSON
${COMMON}
`,
  options: { json: { type: 'boolean' } },
  async run(ctx) {
    if (ctx.positionals.length !== 1) throw new CommandUsageError('Say which torrent: its number from "list", or the start of its info hash');
    return withBackend(ctx, false, async (backend) => {
      const [target] = resolveIds(ctx, await backend.list(), ctx.positionals);
      const detail = await backend.detail((target as TorrentSummary).infoHash);
      if (ctx.values['json'] === true) {
        ctx.out(JSON.stringify(detail, null, 2));
        return EXIT.ok;
      }
      renderShow(detail, { theme: ctx.theme, width: ctx.io.stdout.isTTY ? width(ctx) : Number.MAX_SAFE_INTEGER, homedir: os.homedir() }).forEach((line) => ctx.out(line));
      if (!backend.live && detail.state === 'stopped') {
        ctx.out();
        ctx.out(notRunningNote(ctx));
      }
      return EXIT.ok;
    });
  },
};

const pauseCommand: Command = {
  name: 'pause',
  summary: ['pause <torrent>...', 'Pause torrents (--all: every one)'],
  usage: `Usage: bittorrent-ts pause <torrent>... [options]
       bittorrent-ts pause --all

Stop torrents until you resume them, also after a restart. What they have
downloaded is kept.

Options:
  --all                Pause every torrent
${COMMON}
`,
  options: { all: { type: 'boolean' } },
  async run(ctx) {
    return withBackend(ctx, true, async (backend) => {
      const list = await backend.list();
      const chosen = targets(ctx, list);
      if (chosen.length === 0) ctx.out(noTorrentsYet(ctx));
      for (const t of chosen) {
        if (t.state === 'done') {
          ctx.out(`${torrentLabel(t, ctx.theme)} is already done`);
        } else if (t.desired === 'paused') {
          ctx.out(`${torrentLabel(t, ctx.theme)} was already paused`);
        } else {
          await backend.pause(t.infoHash);
          ctx.out(`${ctx.theme.warning('Paused')} ${torrentLabel(t, ctx.theme)}${t.state === 'seeding' ? ctx.theme.dim(' (no longer seeding)') : ''}`);
        }
      }
      return EXIT.ok;
    });
  },
};

const resumeCommand: Command = {
  name: 'resume',
  summary: ['resume <torrent>...', 'Resume paused or failed torrents (--all)'],
  usage: `Usage: bittorrent-ts resume <torrent>... [options]
       bittorrent-ts resume --all

Start paused torrents again, or try failed ones again now. The daemon is
started if it isn't running.

Options:
  --all                Resume every torrent
  --no-start           Don't start the daemon; fail if it isn't running
${COMMON}
`,
  options: { all: { type: 'boolean' }, 'no-start': { type: 'boolean' } },
  async run(ctx) {
    let backend = await openBackend(ctx, true);
    try {
      const list = await backend.list();
      const chosen = targets(ctx, list);
      if (chosen.length === 0) ctx.out(noTorrentsYet(ctx));
      const toRun = chosen.filter((t) => t.state !== 'done');
      if (toRun.length > 0) backend = await ensureDaemon(ctx, backend);
      for (const t of chosen) {
        const running = t.desired === 'running' && t.state !== 'failed' && t.state !== 'stopped';
        if (t.state === 'done') {
          ctx.out(`${torrentLabel(t, ctx.theme)} is already complete`);
        } else if (running && backend.live) {
          ctx.out(`${torrentLabel(t, ctx.theme)} is already running`);
        } else {
          await backend.resume(t.infoHash);
          ctx.out(`${ctx.theme.good('Resumed')} ${torrentLabel(t, ctx.theme)}`);
        }
      }
      return EXIT.ok;
    } finally {
      await backend.close();
    }
  },
};

const removeCommand: Command = {
  name: 'remove',
  aliases: ['rm'],
  summary: ['remove <torrent>...', 'Remove torrents, keeping their files (also: rm)'],
  usage: `Usage: bittorrent-ts remove <torrent>... [options]

Stop torrents and take them out of your library. Their downloaded files stay
where they are, unless you add --delete-files.

Options:
  --delete-files       Also delete what they downloaded (asks first)
  -y, --yes            Don't ask before deleting
${COMMON}
`,
  options: { 'delete-files': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } },
  async run(ctx) {
    const { theme } = ctx;
    if (ctx.positionals.length === 0) throw new CommandUsageError('Say which torrents: their numbers from "list", or the start of their info hash');
    const deleteFiles = ctx.values['delete-files'] === true;
    return withBackend(ctx, true, async (backend) => {
      const chosen = resolveIds(ctx, await backend.list(), ctx.positionals);
      if (deleteFiles && ctx.values['yes'] !== true) {
        if (!ctx.io.stdin?.isTTY || !ctx.io.stdout.isTTY) {
          throw new CommandUsageError('--delete-files asks before deleting; add -y to delete without asking');
        }
        ctx.out(`This deletes ${chosen.length === 1 ? "this torrent's" : `these ${chosen.length} torrents'`} files from disk:`);
        for (const t of chosen) {
          const files = await backend.files(t.infoHash);
          const what = files.files === 0 ? theme.dim('nothing downloaded yet') : `${formatBytes(files.bytes)} in ${displayPath(files.outputPath ?? t.outputDir)}`;
          ctx.out(`  ${torrentLabel(t, theme)}  ${what}`);
        }
        if (!(await confirm(ctx, theme.warning(chosen.length === 1 ? 'Delete it?' : 'Delete them?')))) {
          ctx.out('Nothing removed.');
          return EXIT.ok;
        }
      }
      for (const t of chosen) {
        const result = await backend.remove(t.infoHash, deleteFiles);
        if (result.deleted) {
          const what = result.deleted.files === 0 ? 'there were no files to delete' : `deleted its files (${formatBytes(result.deleted.bytes)})`;
          ctx.out(`${theme.warning('Removed')} ${torrentLabel(t, theme)}; ${what}`);
        } else {
          const kept = t.doneBytes > 0 && t.outputPath !== undefined ? `; its files are still in ${displayPath(t.outputPath)}` : '';
          ctx.out(`${theme.warning('Removed')} ${torrentLabel(t, theme)}${kept}`);
        }
      }
      return EXIT.ok;
    });
  },
};

export const LIBRARY_COMMANDS: Command[] = [addCommand, listCommand, showCommand, pauseCommand, resumeCommand, removeCommand];
