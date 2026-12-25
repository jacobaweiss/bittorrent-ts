import { spawn } from 'child_process';
import { openSync, closeSync, Stats, unwatchFile, watchFile } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Connection, ControlClient, ControlError, ControlServer, Handler, isDaemonRunning, NotRunningError, socketPath } from './control';
import { DaemonLog, DaemonVerbosity } from './daemon-log';
import { parseHostPort } from './dht';
import { acquireLock, LibraryStore, Lock, QUEUE_MOVES, QueueMove } from './library';
import { ensureStateHome, statePaths } from './paths';
import { PeerNetwork, PeerNetworkOptions } from './peer-network';
import { TorrentState } from './summary';
import { DaemonSettings, DEFAULT_MAX_DOWNLOADS, DEFAULT_MAX_SEEDS, DEFAULT_SETTINGS, ManagerOptions, networkOptions, TorrentManager } from './torrent-manager';
import { errorMessage } from './errors';

/** Set in the environment of a daemon started in the background, whose output goes to the log. */
export const DETACHED_ENV = 'BITTORRENT_TS_DETACHED';

/** What `config.json` says, unchecked, by the names it uses; a missing file says nothing. Throws if it isn't a JSON object. */
export async function readSettingsFile(home: string): Promise<Record<string, unknown>> {
  const file = statePaths(home).config;
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return {};
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${errorMessage(err)}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${file} must hold a JSON object`);
  }
  return raw as Record<string, unknown>;
}

/** Reads `config.json`; missing means the defaults. Throws a readable message for bad values. */
export async function loadSettings(home: string): Promise<DaemonSettings> {
  return parseSettings(await readSettingsFile(home), statePaths(home).config);
}

/** Every setting's name in `config.json`. */
export const SETTING_KEYS: readonly string[] = ['port', 'dht', 'udp', 'portMapping', 'uploadLimit', 'peerTimeout', 'downloadDir', 'dhtBootstrap', 'maxActiveDownloads', 'maxActiveSeeds'];

export function parseSettings(raw: Record<string, unknown>, where = 'config.json'): DaemonSettings {
  const bad = (key: string, what: string): Error => new Error(`${where}: "${key}" must be ${what}`);
  const unknown = Object.keys(raw).filter((k) => !SETTING_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`${where}: unknown setting${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')} (known: ${SETTING_KEYS.join(', ')})`);
  }
  const settings: DaemonSettings = { ...DEFAULT_SETTINGS };
  const { port, dht, udp, portMapping, uploadLimit, peerTimeout, downloadDir, dhtBootstrap, maxActiveDownloads, maxActiveSeeds } = raw;
  const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (port !== undefined) {
    if (!isInt(port, 0, 65535)) throw bad('port', 'a whole number from 0 to 65535');
    settings.port = port;
  }
  for (const [key, value] of [['dht', dht], ['udp', udp], ['portMapping', portMapping]] as const) {
    if (value !== undefined && typeof value !== 'boolean') throw bad(key, 'true or false');
  }
  if (udp === false) {
    settings.udp = false;
    settings.dht = false;
    settings.mapPort = false;
  }
  if (dht === false) settings.dht = false;
  if (portMapping === false) settings.mapPort = false;
  if (uploadLimit !== undefined) {
    if (!isInt(uploadLimit, 0)) throw bad('uploadLimit', 'a whole number of KiB per second (0: no uploading)');
    settings.uploadLimit = uploadLimit;
  }
  if (peerTimeout !== undefined) {
    if (!isInt(peerTimeout, 1)) throw bad('peerTimeout', 'a whole number of seconds, at least 1');
    settings.peerTimeout = peerTimeout;
  }
  if (downloadDir !== undefined) {
    if (typeof downloadDir !== 'string' || !path.isAbsolute(downloadDir)) throw bad('downloadDir', 'an absolute path');
    settings.downloadDir = downloadDir;
  }
  for (const [key, value] of [['maxActiveDownloads', maxActiveDownloads], ['maxActiveSeeds', maxActiveSeeds]] as const) {
    if (value === undefined) continue;
    if (!isInt(value, 0)) throw bad(key, 'a whole number of torrents (0: no limit)');
    settings[key] = value;
  }
  if (dhtBootstrap !== undefined) {
    if (!Array.isArray(dhtBootstrap) || !dhtBootstrap.every((v) => typeof v === 'string')) throw bad('dhtBootstrap', 'a list of "host:port"');
    try {
      dhtBootstrap.forEach((v: string) => parseHostPort(v));
    } catch (err) {
      throw new Error(`${where}: "dhtBootstrap": ${errorMessage(err)}`);
    }
    settings.dhtBootstrap = dhtBootstrap as string[];
  }
  return settings;
}

/** What `daemon status` and `hello` report. */
export interface DaemonInfo {
  pid: number;
  startedAt: string;
  home: string;
  log: string;
  settings: DaemonSettings;
  /** The port every torrent accepts peers on; missing if none could be opened. */
  port?: number;
  /** The port the router forwards to it, if it's another. */
  externalPort?: number;
  counts: Partial<Record<TorrentState, number>>;
}

export interface DaemonOptions {
  home: string;
  /** Flags given to `daemon run`, over `config.json`. */
  overrides?: Partial<DaemonSettings>;
  verbosity?: DaemonVerbosity;
  /** Where to say what's happening when run in the foreground. */
  print?: (line: string) => void;
  /** For tests. */
  manager?: Partial<ManagerOptions>;
  /** For tests: how the shared port is opened, over the settings (a host, a mock router). */
  network?: Partial<PeerNetworkOptions>;
  /** Handle SIGINT/SIGTERM. Default true. */
  handleSignals?: boolean;
  /** How often to look for changes to `config.json`; default `CONFIG_POLL_MS`. */
  configPollMs?: number;
}

/**
 * How often the daemon looks at `config.json`. It polls the file's size and
 * time rather than watching it, since editors that save by renaming a new file
 * into place lose a watch on some systems.
 */
export const CONFIG_POLL_MS = 2000;

/** Settings that only a restart applies, by their name in `config.json`. */
const RESTART_SETTINGS: ReadonlyArray<[keyof DaemonSettings, string]> = [
  ['port', 'port'],
  ['dht', 'dht'],
  ['udp', 'udp'],
  ['mapPort', 'portMapping'],
  ['uploadLimit', 'uploadLimit'],
  ['peerTimeout', 'peerTimeout'],
  ['dhtBootstrap', 'dhtBootstrap'],
];

/**
 * Applies a changed `config.json` to a running daemon: the queue's limits at
 * once, and the log says which other changes wait for a restart. A file that
 * doesn't parse changes nothing, and the log says why. Resolves with what the
 * file now says, to compare the next change with.
 */
async function reloadSettings(home: string, manager: TorrentManager, log: DaemonLog, previous: DaemonSettings): Promise<DaemonSettings> {
  let fresh: DaemonSettings;
  try {
    fresh = await loadSettings(home);
  } catch (err) {
    log.write('warning', `${errorMessage(err)}; keeping the settings as they were`);
    return previous;
  }
  const limits = {
    maxActiveDownloads: fresh.maxActiveDownloads ?? DEFAULT_MAX_DOWNLOADS,
    maxActiveSeeds: fresh.maxActiveSeeds ?? DEFAULT_MAX_SEEDS,
  };
  const current = manager.settings;
  if (
    limits.maxActiveDownloads !== (current.maxActiveDownloads ?? DEFAULT_MAX_DOWNLOADS) ||
    limits.maxActiveSeeds !== (current.maxActiveSeeds ?? DEFAULT_MAX_SEEDS)
  ) {
    const describe = (n: number): string => (n === 0 ? 'no limit' : String(n));
    log.write('info', `config.json changed: downloads at once ${describe(limits.maxActiveDownloads)}, seeds at once ${describe(limits.maxActiveSeeds)}`);
    manager.setLimits(limits);
  }
  const later = RESTART_SETTINGS.filter(([key]) => JSON.stringify(fresh[key]) !== JSON.stringify(previous[key])).map(([, name]) => name);
  if (later.length > 0) {
    log.write('info', `config.json changed ${later.join(', ')}: restart the daemon for that to take effect (bittorrent-ts daemon stop, then start)`);
  }
  return fresh;
}

export interface RunningDaemon {
  info(): DaemonInfo;
  manager: TorrentManager;
  log: DaemonLog;
  /** Resolves when the daemon has stopped, for whatever reason. */
  stopped: Promise<void>;
  /** Stops every torrent cleanly and closes the socket. */
  shutdown(): Promise<void>;
}

/** Thrown when another daemon already runs for this state directory. */
export class AlreadyRunningError extends Error {}

/**
 * Starts a daemon in this process: takes the lock, loads the library, opens
 * the control socket, and starts the torrents.
 */
export async function startDaemonHere(options: DaemonOptions): Promise<RunningDaemon> {
  const { home } = options;
  await ensureStateHome(home);
  const paths = statePaths(home);
  const lock = await takeDaemonLock(home);
  let server: ControlServer | undefined;
  let network: PeerNetwork | undefined;
  let stopWatching = (): void => undefined;
  try {
    let fileSettings = await loadSettings(home);
    const settings = { ...fileSettings, ...options.overrides };
    const log = new DaemonLog(paths.log, options.verbosity ?? 0);
    const store = new LibraryStore(home);
    const { library, warnings } = await store.load();
    if (options.print) {
      const print = options.print;
      log.subscribe((line) => print(`${line.time.slice(11, 19)} ${line.level === 'warning' ? 'warning: ' : ''}${line.torrent !== undefined ? `[${line.torrent}] ` : ''}${line.message}`));
    }
    warnings.forEach((w) => log.write('warning', w));
    // One port, one router mapping and one DHT node for every torrent, for as long as the daemon runs.
    const peers = await PeerNetwork.open({ ...networkOptions(settings), log: (message, level) => log.write(level, message), ...options.network });
    network = peers;
    const manager = new TorrentManager({ store, library, settings, log, network: peers, ...options.manager });
    const startedAt = new Date();

    let resolveStopped: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
    let shuttingDown: Promise<void> | undefined;
    const info = (): DaemonInfo => {
      const counts: Partial<Record<TorrentState, number>> = {};
      for (const t of manager.list()) counts[t.state] = (counts[t.state] ?? 0) + 1;
      const { externalPort } = peers;
      return {
        pid: process.pid,
        startedAt: startedAt.toISOString(),
        home,
        log: paths.log,
        settings: manager.settings,
        ...(peers.listener !== undefined && { port: peers.listener.port }),
        ...(externalPort !== undefined && { externalPort }),
        counts,
      };
    };
    const shutdown = (): Promise<void> =>
      (shuttingDown ??= (async () => {
        log.write('info', 'Stopping');
        stopWatching();
        await manager.stop();
        await Promise.all([peers.close(), server?.close()]);
        log.write('info', 'Stopped');
        await lock.release();
        process.off('exit', lock.releaseSync);
        resolveStopped();
      })());

    // A changed config.json applies its queue limits at once (see `reloadSettings`).
    let reloading = Promise.resolve();
    const onConfig = (now: Stats, before: Stats): void => {
      if (now.mtimeMs === before.mtimeMs && now.size === before.size && now.ino === before.ino) return;
      reloading = reloading
        .then(async () => {
          fileSettings = await reloadSettings(home, manager, log, fileSettings);
        })
        .catch((err: unknown) => log.write('warning', `Could not apply config.json: ${errorMessage(err)}`));
    };
    watchFile(paths.config, { interval: options.configPollMs ?? CONFIG_POLL_MS, persistent: false }, onConfig);
    stopWatching = () => unwatchFile(paths.config, onConfig);

    const id = (params: Record<string, unknown>): string => {
      if (typeof params['id'] !== 'string') throw new ControlError('bad-request', 'Missing "id"');
      return manager.resolve(params['id']);
    };
    /**
     * The control protocol's methods. `id` is a list number, an info hash or a
     * unique prefix of one. `get` gives a `TorrentDetail`; the actions give
     * the torrent's `TorrentSummary` after the change. `recheck { id }` checks
     * a torrent's files again: a running (or done) one starts over with the
     * check and then downloads whatever turned out to be missing, a paused one
     * is only checked. It answers at once, and the check shows as state
     * `checking` with `checkPercent`.
     *
     * The queue: `queue { id, move }` moves a torrent to the `top` or
     * `bottom` of the queue (the library's order), or one place `up` or
     * `down`. Its answer's `number` is the torrent's new place, and `queue`
     * its place among those waiting, if it waits. `forceStart { id }` starts
     * a torrent now whatever the limits (`forced: true`) until it's paused.
     */
    const handlers: Record<string, Handler> = {
      status: () => info(),
      list: () => manager.list(),
      add: (params) => {
        const { source, outputDir, paused, seed } = params;
        if (typeof source !== 'string' || source === '') throw new ControlError('bad-request', 'Missing "source"');
        const dir = typeof outputDir === 'string' ? outputDir : settings.downloadDir;
        if (dir === undefined || !path.isAbsolute(dir)) throw new ControlError('bad-request', '"outputDir" must be an absolute path');
        if (!source.startsWith('magnet:') && !path.isAbsolute(source)) throw new ControlError('bad-request', '"source" must be an absolute path or a magnet link');
        return manager.add({ source, outputDir: dir, paused: paused === true, seed: seed === true });
      },
      pause: (params) => manager.pause(id(params)),
      resume: (params) => manager.resume(id(params)),
      recheck: (params) => manager.recheck(id(params)),
      queue: (params) => {
        const move = params['move'];
        if (typeof move !== 'string' || !QUEUE_MOVES.includes(move as QueueMove)) {
          throw new ControlError('bad-request', `"move" must be one of: ${QUEUE_MOVES.join(', ')}`);
        }
        return manager.move(id(params), move as QueueMove);
      },
      forceStart: (params) => manager.forceStart(id(params)),
      get: (params) => manager.detail(id(params)),
      files: (params) => manager.filesOf(id(params)),
      setLogLevel: (params) => {
        const level = params['level'];
        if (level !== 0 && level !== 1 && level !== 2) throw new ControlError('bad-request', '"level" must be 0, 1 or 2');
        log.verbosity = level;
        return { level };
      },
      subscribe: (params, connection) => subscribe(params, connection, manager, log),
      remove: (params) => manager.remove(id(params), params['deleteFiles'] === true),
      shutdown: () => {
        setImmediate(() => void shutdown());
        return { stopping: true };
      },
    };
    server = await ControlServer.listen(socketPath(home), { handlers, hello: () => ({ pid: process.pid, home }) });
    process.on('exit', lock.releaseSync);
    log.write('info', `Daemon started (PID ${process.pid}), ${library.torrents.length} torrent${library.torrents.length === 1 ? '' : 's'} in the library`);
    manager.start();
    return { info, manager, log, stopped, shutdown };
  } catch (err) {
    stopWatching();
    await Promise.all([network?.close(), server?.close()]);
    await lock.release();
    throw err;
  }
}

/** How often subscribers hear about torrents while something changes. */
export const SUBSCRIPTION_INTERVAL_MS = 1000;

/**
 * `subscribe { topics }`: `torrents` sends every torrent's summary at once and
 * then once a second while anything changes, plus `added` and `removed` as
 * they happen; `torrent` (with `id`) the same for one torrent's detail; `log`
 * every log line at or above `level` (`info` or `warning`).
 */
function subscribe(params: Record<string, unknown>, connection: Connection, manager: TorrentManager, log: DaemonLog): unknown {
  const topics = params['topics'];
  if (!Array.isArray(topics) || topics.length === 0 || !topics.every((t) => t === 'torrents' || t === 'torrent' || t === 'log')) {
    throw new ControlError('bad-request', '"topics" must list some of: torrents, torrent, log');
  }
  const stops: Array<() => void> = [];
  connection.onClose(() => stops.splice(0).forEach((stop) => stop()));
  /** Sends `get()` as `event`, at once, then whenever it differs, at most once a second. */
  const watch = (event: string, get: () => unknown | Promise<unknown>): (() => void) => {
    let last = '';
    let busy = false;
    const send = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const data = await get();
        const json = JSON.stringify(data);
        if (json !== last) {
          last = json;
          connection.send(event, data);
        }
      } catch {
        // gone in the meantime; `removed` says so
      } finally {
        busy = false;
      }
    };
    void send();
    const timer = setInterval(() => void send(), SUBSCRIPTION_INTERVAL_MS);
    stops.push(() => clearInterval(timer));
    return () => void send();
  };
  if (topics.includes('torrents')) {
    const refresh = watch('torrents', () => manager.list());
    stops.push(
      manager.on((event) => {
        if (event.type !== 'changed' && event.infoHash !== undefined) connection.send(event.type, { infoHash: event.infoHash });
        refresh();
      }),
    );
  }
  if (topics.includes('torrent')) {
    if (typeof params['id'] !== 'string') throw new ControlError('bad-request', 'The "torrent" topic needs an "id"');
    const infoHash = manager.resolve(params['id']);
    const refresh = watch('torrent', () => manager.detail(infoHash));
    stops.push(
      manager.on((event) => {
        if (event.infoHash === infoHash && event.type === 'removed') connection.send('removed', { infoHash });
        else refresh();
      }),
    );
  }
  if (topics.includes('log')) {
    const level = params['level'] ?? 'info';
    if (level !== 'info' && level !== 'warning') throw new ControlError('bad-request', '"level" must be info or warning');
    stops.push(
      log.subscribe((line) => {
        // Failed peers reach here only at verbosity 2, which asked for them.
        if (level === 'info' || line.level === 'warning') connection.send('log', line);
      }),
    );
  }
  return { topics };
}

/** Takes the lock, waiting a moment for a command that holds it; refuses if a daemon does. */
async function takeDaemonLock(home: string): Promise<Lock> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const lock = await acquireLock(home);
    if ('release' in lock) return lock;
    if (await isDaemonRunning(home, 1000)) {
      throw new AlreadyRunningError(`The daemon is already running (PID ${lock.heldBy})`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Process ${lock.heldBy} holds ${statePaths(home).lock} and doesn't answer. If it's not bittorrent-ts, remove the file`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** `daemon run`: runs until SIGINT/SIGTERM or `daemon stop`, and returns the exit code. */
export async function runDaemon(options: DaemonOptions): Promise<number> {
  const daemon = await startDaemonHere(options);
  let signalled = false;
  const onSignal = (): void => {
    if (signalled) {
      process.exit(1); // second Ctrl+C: don't wait for trackers and routers
    }
    signalled = true;
    void daemon.shutdown();
  };
  if (options.handleSignals !== false) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  try {
    await daemon.stopped;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return 0;
}

/** How to run this program again: Node, ts-node when running from source, and the CLI. */
function cliCommand(): { args: string[]; env: NodeJS.ProcessEnv } {
  const cli = path.join(__dirname, path.extname(__filename) === '.ts' ? 'cli.ts' : 'cli.js');
  if (cli.endsWith('.ts')) {
    return {
      args: ['-r', require.resolve('ts-node/register/transpile-only'), cli],
      env: { TS_NODE_PROJECT: path.join(__dirname, '..', 'tsconfig.json') },
    };
  }
  return { args: [cli], env: {} };
}

/** The last lines of the log, to explain why the daemon didn't start. */
async function logTail(home: string, lines = 8): Promise<string> {
  const text = await fs.readFile(statePaths(home).log, 'utf8').catch(() => '');
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * `daemon start`: starts the daemon in the background and waits until it
 * answers. Resolves with false if one was already running.
 */
export async function startDaemon(home: string, { args = [], timeoutMs = 15_000 }: { args?: string[]; timeoutMs?: number } = {}): Promise<boolean> {
  if (await isDaemonRunning(home)) return false;
  await ensureStateHome(home);
  const { args: command, env } = cliCommand();
  const out = openSync(statePaths(home).log, 'a', 0o600);
  let exited: number | null | undefined;
  try {
    const child = spawn(process.execPath, [...command, 'daemon', 'run', '--home', home, ...args], {
      cwd: home,
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, ...env, [DETACHED_ENV]: '1' },
      windowsHide: true,
    });
    child.on('exit', (code) => (exited = code));
    child.unref();
  } finally {
    closeSync(out);
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await isDaemonRunning(home, 1000)) return true;
    if (exited !== undefined) {
      const tail = await logTail(home);
      throw new Error(`The daemon stopped right after starting${tail ? `. The end of its log:\n${tail}` : ''}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`The daemon didn't answer within ${timeoutMs / 1000} s. See ${statePaths(home).log}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** `daemon stop`: asks the daemon to stop and waits until it has. Resolves with false if none was running. */
export async function stopDaemon(home: string, timeoutMs = 30_000): Promise<boolean> {
  let client: ControlClient;
  try {
    client = await ControlClient.connect(home);
  } catch (err) {
    if (err instanceof NotRunningError) return false;
    throw err;
  }
  const closed = new Promise<void>((resolve) => client.onClose(resolve));
  await client.call('shutdown');
  const timer = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), timeoutMs).unref());
  if ((await Promise.race([closed, timer])) === 'timeout') {
    client.close();
    throw new Error(`The daemon didn't stop within ${timeoutMs / 1000} s`);
  }
  // The socket closes just before the lock is released.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const exists = await fs.access(statePaths(home).lock).then(
      () => true,
      () => false,
    );
    if (!exists) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}
