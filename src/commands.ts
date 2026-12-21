import * as path from 'path';
import { parseArgs, ParseArgsOptionsConfig } from 'util';
import { NotRunningError, RemoteError } from './control';
import type { KeyInput } from './dashboard';
import { AlreadyRunningError, DETACHED_ENV, runDaemon, startDaemon, stopDaemon } from './daemon';
import { DaemonVerbosity } from './daemon-log';
import { parseHostPort } from './dht';
import { formatDuration } from './format';
import { defaultStateHome } from './paths';
import { ColorLevel, chooseColorLevel, createTheme, printable, Theme } from './theme';
import { DaemonSettings } from './torrent-manager';
import { daemonInfo, describeDaemonSettings, LIBRARY_COMMANDS } from './library-commands';

/** Exit codes of the subcommands. */
export const EXIT = { ok: 0, failed: 1, usage: 2, notRunning: 3 } as const;

export class CommandUsageError extends Error {}

/** What a command can read and write. */
export interface CommandIO {
  stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  /** For confirmations. */
  stdin?: KeyInput;
  colorLevel?: ColorLevel;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** What a command gets to run with. */
export interface CommandContext {
  io: CommandIO;
  values: Record<string, string | boolean | Array<string | boolean> | undefined>;
  positionals: string[];
  /** The state directory. */
  home: string;
  cwd: string;
  /** For stdout and stderr. */
  theme: Theme;
  errTheme: Theme;
  out(line?: string): void;
  err(line?: string): void;
}

export interface Command {
  name: string;
  aliases?: string[];
  /** One line for the list in `--help`: the arguments, then what it does. */
  summary: [string, string];
  /** `help <command>`. */
  usage: string;
  options: ParseArgsOptionsConfig;
  run(context: CommandContext): Promise<number>;
}

/** Options every command takes. */
const COMMON_OPTIONS: ParseArgsOptionsConfig = {
  home: { type: 'string' },
  'no-color': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export const COMMON_USAGE = `  --home <dir>         Use this state directory instead of the usual one
                       (also: set BITTORRENT_TS_HOME)
  --no-color           Don't use color (also: set NO_COLOR)
  -h, --help           Show this help`;

const DAEMON_USAGE = `Usage: bittorrent-ts daemon start|stop|status|run [options]

The daemon is the background process that downloads and seeds the torrents
you add. "add" and "resume" start it when needed, so you rarely need these.

Commands:
  start                Start it in the background
  stop                 Stop it; every torrent stops, and continues when it
                       starts again
  status               Say whether it's running, and how
  run                  Run it here, printing what it does, until Ctrl+C

Options for start and run (they override config.json in the state directory):
  -p, --port <number>  Port of the first torrent; the others use the next ones
  --no-dht             Don't look for peers in the DHT
  --no-udp             Send no UDP traffic: no DHT, UDP trackers, or port mapping
  --no-port-mapping    Don't ask the router to forward ports
  --upload-limit <n>   Upload at most this many KiB/s, for all torrents together
  --peer-timeout <s>   Give up on a torrent after this long with no peer
  --dht-bootstrap <host:port>
                       DHT node to start from (can be repeated)
  -v, --verbose        Log every failed peer connection too
${COMMON_USAGE}
`;

function settingsFromFlags(values: CommandContext['values']): Partial<DaemonSettings> {
  const overrides: Partial<DaemonSettings> = {};
  const port = values['port'];
  if (typeof port === 'string') {
    if (!/^\d+$/.test(port) || Number(port) > 65535) throw new CommandUsageError(`Invalid port "${port}": must be an integer from 0 to 65535`);
    overrides.port = Number(port);
  }
  const limit = values['upload-limit'];
  if (typeof limit === 'string') {
    if (!/^\d+$/.test(limit)) throw new CommandUsageError(`Invalid upload limit "${limit}": must be a whole number of KiB per second`);
    overrides.uploadLimit = Number(limit);
  }
  const timeout = values['peer-timeout'];
  if (typeof timeout === 'string') {
    if (!/^\d+$/.test(timeout) || Number(timeout) < 1) throw new CommandUsageError(`Invalid peer timeout "${timeout}": must be a whole number of seconds, at least 1`);
    overrides.peerTimeout = Number(timeout);
  }
  if (values['no-udp'] === true) Object.assign(overrides, { udp: false, dht: false, mapPort: false });
  if (values['no-dht'] === true) overrides.dht = false;
  if (values['no-port-mapping'] === true) overrides.mapPort = false;
  const bootstrap = values['dht-bootstrap'];
  if (Array.isArray(bootstrap)) {
    const nodes = bootstrap.filter((b): b is string => typeof b === 'string');
    try {
      nodes.forEach(parseHostPort);
    } catch (err) {
      throw new CommandUsageError(`--dht-bootstrap: ${err instanceof Error ? err.message : String(err)}`);
    }
    overrides.dhtBootstrap = nodes;
  }
  return overrides;
}

/** The flags of `daemon start`, to pass on to the `daemon run` it starts. */
function forwardedFlags(values: CommandContext['values']): string[] {
  const args: string[] = [];
  for (const name of ['port', 'upload-limit', 'peer-timeout']) {
    const value = values[name];
    if (typeof value === 'string') args.push(`--${name}`, value);
  }
  for (const name of ['no-dht', 'no-udp', 'no-port-mapping']) {
    if (values[name] === true) args.push(`--${name}`);
  }
  const bootstrap = values['dht-bootstrap'];
  if (Array.isArray(bootstrap)) bootstrap.forEach((b) => args.push('--dht-bootstrap', String(b)));
  const verbose = values['verbose'];
  if (Array.isArray(verbose)) verbose.forEach(() => args.push('-v'));
  return args;
}

const daemonCommand: Command = {
  name: 'daemon',
  summary: ['daemon start|stop|status', 'Control the background process that runs them'],
  usage: DAEMON_USAGE,
  options: {
    port: { type: 'string', short: 'p' },
    'no-dht': { type: 'boolean' },
    'no-udp': { type: 'boolean' },
    'no-port-mapping': { type: 'boolean' },
    'upload-limit': { type: 'string' },
    'peer-timeout': { type: 'string' },
    'dht-bootstrap': { type: 'string', multiple: true },
    verbose: { type: 'boolean', short: 'v', multiple: true },
  },
  async run(ctx) {
    const [action, ...rest] = ctx.positionals;
    if (action === undefined) throw new CommandUsageError('Say what to do: daemon start, stop, status, or run');
    if (rest.length > 0) throw new CommandUsageError(`Unexpected argument "${rest[0]}"`);
    const { theme, home } = ctx;
    const hasRunFlags = forwardedFlags(ctx.values).length > 0;
    switch (action) {
      case 'start': {
        settingsFromFlags(ctx.values); // checks them before starting anything
        const started = await startDaemon(home, { args: forwardedFlags(ctx.values) });
        const info = await daemonInfo(home);
        if (!started) {
          ctx.out(`The daemon is already running${info ? ` (PID ${info.pid})` : ''}.${hasRunFlags ? ' Stop it first to change its options.' : ''}`);
          return EXIT.ok;
        }
        ctx.out(`${theme.good('Daemon started')}${info ? ` (PID ${info.pid})` : ''}. Log: ${printable(info?.log ?? home)}`);
        return EXIT.ok;
      }
      case 'stop': {
        if (hasRunFlags) throw new CommandUsageError('"daemon stop" takes no options but --home');
        const stopped = await stopDaemon(home);
        ctx.out(stopped ? `${theme.good('Daemon stopped.')} Torrents continue when it starts again.` : "The daemon isn't running.");
        return EXIT.ok;
      }
      case 'status': {
        if (hasRunFlags) throw new CommandUsageError('"daemon status" takes no options but --home');
        const info = await daemonInfo(home);
        if (!info) {
          ctx.out(`The daemon isn't running. Start it with: ${theme.download('bittorrent-ts daemon start')}`);
          return EXIT.notRunning;
        }
        const row = (label: string, value: string): string => `  ${theme.label(label.padEnd(16))} ${value}`;
        const counts = Object.entries(info.counts).map(([state, n]) => `${n} ${state}`);
        ctx.out(`${theme.good('Daemon running')} (PID ${info.pid}) for ${formatDuration(Date.now() - Date.parse(info.startedAt))}`);
        ctx.out(row('Torrents', counts.length > 0 ? counts.join(' · ') : 'none'));
        ctx.out(row('Settings', describeDaemonSettings(info.settings).join(' · ')));
        ctx.out(row('State directory', printable(info.home)));
        ctx.out(row('Log', printable(info.log)));
        return EXIT.ok;
      }
      case 'run': {
        const verbose = ctx.values['verbose'];
        const verbosity = Math.min(Array.isArray(verbose) ? verbose.length : 0, 2) as DaemonVerbosity;
        const detached = (ctx.io.env ?? process.env)[DETACHED_ENV] === '1';
        return runDaemon({
          home,
          overrides: settingsFromFlags(ctx.values),
          verbosity,
          ...(!detached && { print: (line: string) => ctx.out(line) }),
        });
      }
      default:
        throw new CommandUsageError(`Unknown daemon command "${action}": use start, stop, status, or run`);
    }
  },
};

export const COMMANDS: Command[] = [...LIBRARY_COMMANDS, daemonCommand];

export function findCommand(name: string | undefined): Command | undefined {
  if (name === undefined) return undefined;
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

/** The list of commands for `--help`. */
export function commandList(): string {
  return COMMANDS.map(({ summary: [args, what] }) => {
    const left = `  ${args}`;
    return left.length <= 22 ? `${left.padEnd(23)}${what}` : `${left}\n${' '.repeat(23)}${what}`;
  }).join('\n');
}

/** Edit distance, for suggesting a command when a word is mistyped. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j] as number;
      row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length] as number;
}

/** The command a mistyped word was probably meant to be. */
export function suggestCommand(word: string): string | undefined {
  let best: { name: string; d: number } | undefined;
  for (const command of COMMANDS) {
    for (const name of [command.name, ...(command.aliases ?? [])]) {
      const d = distance(word.toLowerCase(), name);
      if (d <= 2 && d < name.length && (!best || d < best.d)) best = { name: command.name, d };
    }
  }
  return best?.name;
}

function themeFor(io: CommandIO, stream: { isTTY?: boolean }, color: boolean): Theme {
  const env = io.env ?? process.env;
  const level = chooseColorLevel({ isTTY: stream.isTTY === true, disabled: !color, env });
  return createTheme(stream.isTTY && color && level > 0 ? (io.colorLevel ?? level) : 0);
}

/** `help <command>`, with headings and options highlighted. */
export function colorHelp(text: string, theme: Theme): string {
  return text
    .replace(/^([A-Z][A-Za-z ,()"]*):$/gm, (heading) => theme.heading(heading))
    .replace(/^(Usage):/gm, (heading) => theme.heading(heading))
    .replace(/^(  )(-.*?|[a-z][a-z|<>.\- ]*?)(?=  |$)/gm, (_line, indent: string, item: string) => indent + theme.download(item));
}

/** Runs a subcommand and resolves with its exit code. */
export async function runCommand(command: Command, argv: string[], io: CommandIO): Promise<number> {
  const color = !argv.includes('--no-color');
  const theme = themeFor(io, io.stdout, color);
  const errTheme = themeFor(io, io.stderr, color);
  const out = (line = ''): void => void io.stdout.write(`${line}\n`);
  const err = (line = ''): void => void io.stderr.write(`${line}\n`);
  const usageHint = `Run "bittorrent-ts help ${command.name}" for usage.`;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { ...COMMON_OPTIONS, ...command.options } });
  } catch (e) {
    err(`${errTheme.error('Error:')} ${e instanceof Error ? e.message : String(e)}\n\n${usageHint}`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  if (values['help'] === true) {
    io.stdout.write(colorHelp(command.usage, theme));
    return EXIT.ok;
  }
  const env = io.env ?? process.env;
  const homeFlag = values['home'];
  if (homeFlag === '') {
    err(`${errTheme.error('Error:')} --home must not be empty\n\n${usageHint}`);
    return EXIT.usage;
  }
  const cwd = io.cwd ?? process.cwd();
  const home = typeof homeFlag === 'string' ? path.resolve(cwd, homeFlag) : defaultStateHome({ env });
  const context: CommandContext = { io, values, positionals, home, cwd, theme, errTheme, out, err };
  try {
    return await command.run(context);
  } catch (e) {
    if (e instanceof CommandUsageError) {
      err(`${errTheme.error('Error:')} ${e.message}\n\n${usageHint}`);
      return EXIT.usage;
    }
    if (e instanceof NotRunningError) {
      err(`${errTheme.error('Error:')} The daemon isn't running. Start it with: bittorrent-ts daemon start`);
      return EXIT.notRunning;
    }
    if (e instanceof RemoteError && (e.code === 'not-found' || e.code === 'ambiguous' || e.code === 'bad-request')) {
      err(`${errTheme.error('Error:')} ${printable(e.message)}`);
      return EXIT.usage;
    }
    if (e instanceof AlreadyRunningError) {
      err(`${errTheme.error('Error:')} ${e.message}`);
      return EXIT.failed;
    }
    const message = e instanceof Error ? e.message : String(e);
    err(`${errTheme.error('Error:')} ${message.split('\n').map(printable).join('\n')}`);
    return EXIT.failed;
  }
}
