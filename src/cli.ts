#!/usr/bin/env node
import { existsSync } from 'fs';
import * as path from 'path';
import { parseArgs } from 'util';
import { ClientEvent, downloadFromMagnetLink, downloadFromTorrentFile } from './client';
import { parseHostPort } from './dht';
import { DEFAULT_PEER_TIMEOUT_MS } from './downloader';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { Dashboard, KeyInput } from './dashboard';
import { CliOutput, LineOutput } from './line-output';
import { TorrentSession } from './session';
import { ColorLevel, chooseColorLevel, createTheme, printable, Theme } from './theme';
import { colorHelp, commandList, COMMANDS, EXIT, findCommand, runCommand, suggestCommand } from './commands';
import { homeCommand } from './library-commands';
import { DEFAULT_PORT } from './tracker';
import { RateLimiter } from './uploader';

export { formatBytes, formatDuration, formatProgressLine, formatSpeed } from './format';
export { PEER_FAILURE_SUMMARY_MS, PeerFailureSummary, ProgressDisplay } from './line-output';

export const USAGE = `Usage: bittorrent-ts <torrent-file>... [options]
       bittorrent-ts '<magnet-link>'... [options]
       bittorrent-ts <command> [arguments]

Download single-file or multi-file torrents, from .torrent files or
magnet links (in quotes, since they contain &), several at once if you
like. Peers come from HTTP(S) and UDP trackers, the DHT, peer exchange,
and peers that connect to you. Run with nothing else to see your torrents.

Commands, for torrents that keep going in the background:
${commandList()}

  <torrent> is the number "list" shows, or the start of the info hash.
  Run "bittorrent-ts help <command>" for a command's options. To download
  a file that is called like a command, write ./add.

Options:
  -o, --out <path>     Output file, or an existing directory to save into
                       (default: ./<torrent name>). A multi-file torrent is
                       always saved in a <torrent name> directory inside it.
                       With several torrents, it is always a directory.
  -p, --port <number>  Port to accept peers on and report to trackers
                       (default: ${DEFAULT_PORT}). If it's taken, the next free one
                       of the 10 after it is used. 0 picks any free port.
                       With several torrents, each uses the next port.
  --no-dht             Don't look for peers in the DHT. UDP trackers are still
                       used; see --no-udp.
  --no-udp             Send no UDP traffic: no DHT, no UDP trackers, and no
                       port mapping
  --no-port-mapping    Don't ask the router to forward the port to this computer
  --dht-bootstrap <host:port>
                       DHT node to start from instead of the well-known ones
                       (can be repeated)
  --no-keep            Delete the partial download when interrupted or on failure,
                       instead of keeping it to be resumed
  --peer-timeout <s>   Give up after this many seconds with no connected peer
                       (default: ${DEFAULT_PEER_TIMEOUT_MS / 1000})
  --upload-limit <n>   Upload at most this many KiB per second to other peers,
                       for all torrents together (default: no limit).
                       0 turns uploading off.
  --seed               Keep uploading after the download ends, until Ctrl+C
  -v, --verbose        Print details about peers, trackers, and the DHT. Twice
                       (-vv) also lists every peer connection that fails.
  --plain              Print progress line by line instead of the live dashboard
  --no-color           Don't use color (also: set NO_COLOR)
  -h, --help           Show this help

Press Ctrl+C to stop. Run the same command again to continue the download.
`;

export class UsageError extends Error {}

export interface CliArgs {
  help: boolean;
  /** 0: only results and errors, 1: details, 2: also every peer that fails. */
  verbose: number;
  color: boolean;
  /** Line-by-line output even in a terminal. */
  plain: boolean;
  /** A `.torrent` file or a magnet link. */
  /** `.torrent` paths and magnet links. Empty with `--help`. */
  sources: string[];
  out?: string;
  port: number;
  dht: boolean;
  udp: boolean;
  /** Ask the router to forward the port. */
  mapPort: boolean;
  /** Keep the partial download if it doesn't finish. */
  keep: boolean;
  /** `host:port` of DHT nodes to start from; undefined means the well-known ones. */
  dhtBootstrap?: string[];
  /** KiB per second; 0 means no uploading, undefined no limit. */
  uploadLimit?: number;
  /** Keep uploading once the download is complete. */
  seed: boolean;
  /** Seconds; undefined means the default. */
  peerTimeout?: number;
}

/** Parses command-line arguments (without the `node script` prefix). */
export function parseCliArgs(argv: string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        out: { type: 'string', short: 'o' },
        port: { type: 'string', short: 'p' },
        'peer-timeout': { type: 'string' },
        'no-dht': { type: 'boolean' },
        'no-udp': { type: 'boolean' },
        'no-port-mapping': { type: 'boolean' },
        'no-keep': { type: 'boolean' },
        'upload-limit': { type: 'string' },
        seed: { type: 'boolean' },
        'dht-bootstrap': { type: 'string', multiple: true },
        verbose: { type: 'boolean', short: 'v', multiple: true },
        'no-color': { type: 'boolean' },
        plain: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals, tokens } = parsed;

  // `-out=x` is valid short-option syntax for `-o` with the value `ut=x`, which
  // silently produces a nonsense output name. Catch the single-dash long form.
  for (const token of tokens) {
    if (token.kind !== 'option' || !token.inlineValue || token.value === undefined) {
      continue;
    }
    const longName = token.name === 'out' ? 'out' : token.name === 'port' ? 'port' : undefined;
    const rest = longName?.slice(1);
    if (longName && token.rawName === `-${longName[0]}` && token.value.startsWith(`${rest}=`)) {
      const value = token.value.slice(`${rest}=`.length);
      throw new UsageError(
        `"-${longName}=${value}" was read as "-${longName[0]} ${token.value}". ` +
          `Use "--${longName}=${value}" or "-${longName[0]} ${value}"`,
      );
    }
  }
  const help = values.help === true;
  const color = values['no-color'] !== true;
  const plain = values.plain === true;
  const verbose = Math.min(values.verbose?.length ?? 0, 2);

  let port = DEFAULT_PORT;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535) {
      throw new UsageError(`Invalid port "${values.port}": must be an integer from 0 to 65535`);
    }
  }
  let peerTimeout: number | undefined;
  const rawTimeout = values['peer-timeout'];
  if (rawTimeout !== undefined) {
    peerTimeout = Number(rawTimeout);
    if (!/^\d+$/.test(rawTimeout) || peerTimeout < 1) {
      throw new UsageError(`Invalid peer timeout "${rawTimeout}": must be a whole number of seconds, at least 1`);
    }
  }
  let uploadLimit: number | undefined;
  const rawLimit = values['upload-limit'];
  if (rawLimit !== undefined) {
    uploadLimit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(uploadLimit * 1024)) {
      throw new UsageError(`Invalid upload limit "${rawLimit}": must be a whole number of KiB per second`);
    }
  }
  const seed = values.seed === true;
  if (seed && uploadLimit === 0) {
    throw new UsageError('--seed cannot be used with --upload-limit 0, which turns uploading off');
  }
  const udp = values['no-udp'] !== true;
  const mapPort = udp && values['no-port-mapping'] !== true;
  const keep = values['no-keep'] !== true;
  const dht = udp && values['no-dht'] !== true;
  const dhtBootstrap = values['dht-bootstrap'];
  try {
    dhtBootstrap?.forEach(parseHostPort);
  } catch (err) {
    throw new UsageError(`--dht-bootstrap: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (help) {
    return { help, verbose, color, plain, port, dht, udp, mapPort, keep, seed, sources: [] };
  }
  if (positionals.length === 0) {
    throw new UsageError('Missing <torrent-file> argument (or a magnet link)');
  }
  for (const source of positionals) {
    if (isMagnetLink(source)) {
      try {
        parseMagnetLink(source);
      } catch (err) {
        throw new UsageError(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (values.out === '') {
    throw new UsageError('--out must not be empty');
  }
  return {
    help,
    verbose,
    color,
    plain,
    port,
    dht,
    udp,
    mapPort,
    keep,
    seed,
    sources: positionals,
    ...(values.out !== undefined && { out: values.out }),
    ...(uploadLimit !== undefined && { uploadLimit }),
    ...(peerTimeout !== undefined && { peerTimeout }),
    ...(dhtBootstrap !== undefined && { dhtBootstrap }),
  };
}

export interface CliIO {
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  /** Keys for the dashboard, if this is a terminal. */
  stdin?: KeyInput;
  /** Default: whatever the terminal supports. */
  colorLevel?: ColorLevel;
  /** For `TERM` and `NO_COLOR`. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
}

const SIGNAL_EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

function themeFor(io: CliIO, stream: { isTTY?: boolean }, color: boolean): Theme {
  const level = chooseColorLevel({ isTTY: stream.isTTY === true, disabled: !color, env: io.env ?? process.env });
  return createTheme(stream.isTTY && color ? (io.colorLevel ?? level) : 0);
}

/** `--help` with its headings and options highlighted. */
function colorUsage(theme: Theme): string {
  return USAGE.replace(/^(Options|Commands\b.*?):$/gm, (heading) => theme.heading(heading))
    .replace(/^Usage:/m, (heading) => theme.heading(heading))
    .replace(/^(  )(-.*?)(?=  |$)/gm, (_line, indent: string, option: string) => indent + theme.download(option))
    .replace(/^(  )([a-z][a-z|<>.\- ]*?)(?=  |$)/gm, (_line, indent: string, command: string) => indent + theme.download(command));
}

/** The options in effect, for the dashboard. */
export function describeSettings(args: CliArgs): string[] {
  const onOff = (on: boolean): string => (on ? 'on' : 'off');
  const limit = args.uploadLimit === undefined ? 'none' : args.uploadLimit === 0 ? 'no uploads' : `${args.uploadLimit} KiB/s`;
  return [
    `Port ${args.port === 0 ? 'any' : args.port}`,
    `DHT ${onOff(args.dht)}`,
    `UDP ${onOff(args.udp)}`,
    `Port mapping ${onOff(args.mapPort)}`,
    `Upload limit ${limit}`,
    `Seed ${onOff(args.seed)}`,
    `Keep partial ${onOff(args.keep)}`,
  ];
}

/** Paths are compared like this, so that two torrents are never saved to one place. */
function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.normalize('NFC').toLowerCase() : resolved;
}

/**
 * Runs the CLI and resolves with the process exit code: 0 when every torrent
 * finished, 1 on an error, 130/143 when interrupted by SIGINT/SIGTERM.
 */
export async function main(argv: string[], io: CliIO = process): Promise<number> {
  const [first, ...rest] = argv;
  if (first === 'help') {
    return help(rest, io);
  }
  const command = findCommand(first);
  if (command) {
    return runCommand(command, rest, io);
  }
  const bare = isBare(argv);
  if (bare && io.stdout.isTTY) {
    return runCommand(homeCommand, argv, io);
  }
  let args: CliArgs;
  try {
    // Outside a terminal, plain `bittorrent-ts` says what it needs, as it always has.
    args = parseCliArgs(bare ? argv.filter((a) => a === '--no-color') : argv);
  } catch (err) {
    if (err instanceof UsageError) {
      const { error } = themeFor(io, io.stderr, !argv.includes('--no-color'));
      io.stderr.write(`${error('Error:')} ${err.message}\n\nRun "bittorrent-ts --help" for usage.\n`);
      return 1;
    }
    throw err;
  }
  if (args.help || args.sources.length === 0) {
    io.stdout.write(colorUsage(themeFor(io, io.stdout, args.color)));
    return 0;
  }
  const theme = themeFor(io, io.stdout, args.color);
  const errTheme = themeFor(io, io.stderr, args.color);
  const mistyped = args.sources.find((source) => /^[a-z][a-z-]*$/i.test(source) && !existsSync(source));
  if (mistyped !== undefined) {
    const suggestion = suggestCommand(mistyped);
    io.stderr.write(
      `${errTheme.error('Error:')} No such file or command "${mistyped}".` +
        `${suggestion ? ` Did you mean "bittorrent-ts ${suggestion}"?` : ''}\n\nRun "bittorrent-ts --help" for usage.\n`,
    );
    return 1;
  }
  const sessions = args.sources.map((source) => new TorrentSession(source));
  let interrupted: NodeJS.Signals | undefined;
  let output: CliOutput;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupted) {
      output.notice('Forcing exit.');
      process.exit(SIGNAL_EXIT_CODES[signal] ?? 1);
    }
    interrupted = signal;
    output.notice(`Received ${signal}, stopping (press Ctrl+C again to force)...`);
    sessions.forEach((session) => session.controller.abort());
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const outputOptions = {
    stdout: io.stdout,
    stderr: io.stderr,
    theme,
    errTheme,
    verbose: args.verbose,
    seed: args.seed,
    keep: args.keep,
  };
  output =
    io.stdout.isTTY && !args.plain && (io.env ?? process.env)['TERM'] !== 'dumb'
      ? new Dashboard(sessions, {
          ...outputOptions,
          settings: describeSettings(args),
          ...(io.stdin !== undefined && { keys: { input: io.stdin, onQuit: () => onSignal('SIGINT') } }),
        })
      : new LineOutput(sessions, outputOptions);
  // Shows the cursor again however the process ends.
  const restoreCursor = (): void => {
    if (output instanceof Dashboard) {
      output.stopReadingKeys();
      io.stdout.write('\x1b[?25h');
    }
  };
  process.once('exit', restoreCursor);

  // With several torrents, --out is a directory.
  const out = args.out !== undefined && sessions.length > 1 && !/[\\/]$/.test(args.out) ? args.out + path.sep : args.out;
  const uploadLimit = args.uploadLimit === undefined || args.uploadLimit === 0 ? args.uploadLimit : new RateLimiter(args.uploadLimit * 1024);
  /** Where each torrent is saved, so that no two torrents use the same place. */
  const claimed = new Map<string, TorrentSession>();

  const run = async (session: TorrentSession, index: number): Promise<void> => {
    const onEvent = (event: ClientEvent): void => {
      if (event.type === 'metadata') {
        const key = pathKey(event.outputPath);
        if ((claimed.get(key) ?? session) !== session) {
          throw new Error(`Another torrent on the command line is saved to ${printable(event.outputPath)} too. Use --out to save them apart.`);
        }
        claimed.set(key, session);
      }
      session.handle(event);
      output.event(session, event);
    };
    try {
      const start = isMagnetLink(session.source) ? downloadFromMagnetLink : downloadFromTorrentFile;
      const result = await start(session.source, {
        // Each torrent listens on its own port.
        port: args.port === 0 || args.port + index > 65535 ? 0 : args.port + index,
        listen: true,
        udp: args.udp,
        mapPort: args.mapPort,
        keepPartial: args.keep,
        seed: args.seed,
        ...(uploadLimit !== undefined && { uploadLimit }),
        dht: args.dht && (args.dhtBootstrap ? { bootstrap: args.dhtBootstrap } : true),
        signal: session.controller.signal,
        ...(args.peerTimeout !== undefined && { peerTimeoutMs: args.peerTimeout * 1000 }),
        onEvent,
        ...(out !== undefined && { out }),
      });
      session.succeeded(result);
    } catch (err) {
      session.failed(err);
    }
    output.finished(session, interrupted !== undefined);
  };

  try {
    await Promise.all(sessions.map(run));
    if (sessions.some((session) => session.status === 'failed')) {
      return 1;
    }
    if (interrupted && !sessions.every((session) => session.status === 'done')) {
      return SIGNAL_EXIT_CODES[interrupted] ?? 1;
    }
    return 0; // done, or stopped one by one from the dashboard
  } finally {
    output.close();
    process.off('exit', restoreCursor);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** No torrent and no download options: just `--home` or `--no-color`, if anything. */
function isBare(argv: string[]): boolean {
  try {
    const { positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { home: { type: 'string' }, 'no-color': { type: 'boolean' } } });
    return positionals.length === 0;
  } catch {
    return false; // download options: the usual path explains what's missing
  }
}

/** `help` and `help <command>`. */
function help(args: string[], io: CliIO): number {
  const color = !args.includes('--no-color');
  const words = args.filter((a) => a !== '--no-color');
  if (words.length === 0) {
    io.stdout.write(colorUsage(themeFor(io, io.stdout, color)));
    return 0;
  }
  const command = findCommand(words[0]);
  if (!command || words.length > 1) {
    const { error } = themeFor(io, io.stderr, color);
    const suggestion = words[0] === undefined ? undefined : suggestCommand(words[0]);
    io.stderr.write(
      `${error('Error:')} No command "${words.join(' ')}".${suggestion ? ` Did you mean "${suggestion}"?` : ''} ` +
        `The commands are: ${COMMANDS.map((c) => c.name).join(', ')}\n`,
    );
    return EXIT.usage;
  }
  io.stdout.write(colorHelp(command.usage, themeFor(io, io.stdout, color)));
  return 0;
}

if (require.main === module) {
  // Set exitCode rather than calling process.exit(), so a leaked socket or
  // timer would show up as a hang instead of being masked.
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
