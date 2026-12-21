import { ParseArgsOptionsConfig } from 'util';
import type { KeyInput } from './dashboard';
import { ColorLevel, Theme } from './theme';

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
