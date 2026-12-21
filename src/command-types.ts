import { ParseArgsOptionsConfig } from 'util';
import type { KeyInput } from './dashboard';
import { ColorLevel, Theme } from './theme';

/** Exit codes of the subcommands. */
export const EXIT = { ok: 0, failed: 1, usage: 2, notRunning: 3 } as const;

export class CommandUsageError extends Error {}

// The number options, checked the same way by the download command and the daemon commands.

export function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
    throw new CommandUsageError(`Invalid port "${raw}": must be an integer from 0 to 65535`);
  }
  return Number(raw);
}

/** In KiB per second; 0 turns uploading off. */
export function parseUploadLimit(raw: string): number {
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw) * 1024)) {
    throw new CommandUsageError(`Invalid upload limit "${raw}": must be a whole number of KiB per second`);
  }
  return Number(raw);
}

/** In seconds. */
export function parsePeerTimeout(raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new CommandUsageError(`Invalid peer timeout "${raw}": must be a whole number of seconds, at least 1`);
  }
  return Number(raw);
}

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

/** Options every command takes, for its help. */
export const COMMON_USAGE = `  --home <dir>         Use this state directory instead of the usual one
                       (also: set BITTORRENT_TS_HOME)
  --no-color           Don't use color (also: set NO_COLOR)
  -h, --help           Show this help`;

/**
 * Asks a yes/no question on the terminal. With `byDefault` no, only an answer
 * starting with y is yes; with yes, anything but an answer starting with n.
 */
export function confirm(ctx: CommandContext, question: string, byDefault: 'yes' | 'no' = 'no'): Promise<boolean> {
  const input = ctx.io.stdin;
  if (!input) return Promise.resolve(false);
  ctx.io.stdout.write(`${question} ${byDefault === 'yes' ? '[Y/n]' : '[y/N]'} `);
  return new Promise((resolve) => {
    let answer = '';
    const onData = (data: string | Buffer): void => {
      answer += data.toString();
      if (!answer.includes('\n') && !answer.includes('\r')) return;
      input.off('data', onData);
      input.pause();
      resolve(byDefault === 'yes' ? !/^\s*n/i.test(answer) : /^\s*y/i.test(answer));
    };
    input.on('data', onData);
    input.resume();
  });
}
