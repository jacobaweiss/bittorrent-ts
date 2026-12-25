import { Command, CommandContext, COMMON_USAGE, CommandUsageError, EXIT } from '../command-types';
import { isDaemonRunning, NotRunningError } from '../control';
import { startDaemon } from '../daemon';
import { isRunning } from '../torrent-rows';
import { TorrentSummary } from '../summary';
import { runDashboard } from './dashboard-app';
import { TerminalOutput } from './screen';

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/** Whether the dashboard can take over this terminal: keys to read, a screen to draw on. */
export function canShowDashboard(ctx: CommandContext): boolean {
  const { stdin, stdout, env = process.env } = ctx.io;
  return stdout.isTTY === true && stdin?.isTTY === true && stdin.setRawMode !== undefined && env['TERM'] !== 'dumb';
}

/** Makes sure the daemon runs, saying so while it starts; `--no-start` refuses instead. */
async function ensureDaemon(ctx: CommandContext): Promise<void> {
  if (await isDaemonRunning(ctx.home)) return;
  if (ctx.values['no-start'] === true) throw new NotRunningError(ctx.home);
  ctx.io.stdout.write(ctx.theme.dim('Starting…'));
  try {
    await startDaemon(ctx.home);
  } finally {
    ctx.io.stdout.write('\r\x1b[2K');
  }
}

/** What carries on after leaving, in a sentence. */
export function whatContinues(torrents: readonly TorrentSummary[]): string {
  const active = torrents.filter((t) => isRunning(t) || t.state === 'queued');
  const sharing = active.filter((t) => t.state === 'seeding' || (t.state === 'queued' && t.queue?.kind === 'seed')).length;
  const downloads = active.length - sharing;
  const again = 'Run bittorrent-ts to see';
  if (downloads > 0) return `${downloads === 1 ? '1 download continues' : `${downloads} downloads continue`} in the background. ${again} ${downloads === 1 ? 'it' : 'them'}.`;
  if (sharing > 0) return `Still sharing ${sharing} finished ${sharing === 1 ? 'download' : 'downloads'} in the background. ${again} ${sharing === 1 ? 'it' : 'them'}.`;
  return 'Run bittorrent-ts to come back.';
}

/** Opens the dashboard, starting the daemon if needed, until the user leaves it; then says what carries on. */
export async function showDashboard(ctx: CommandContext): Promise<number> {
  const { io, theme } = ctx;
  await ensureDaemon(ctx);
  const { torrents, signal, firstTime } = await runDashboard({
    home: ctx.home,
    cwd: ctx.cwd,
    ...(io.env && { env: io.env }),
    input: io.stdin as NonNullable<typeof io.stdin>,
    output: io.stdout as unknown as TerminalOutput,
    theme,
  });
  if (signal === 'SIGHUP') return 128 + 1; // the terminal is gone: nobody to tell
  ctx.out(whatContinues(torrents));
  if (firstTime) ctx.out(theme.dim('To stop everything that runs in the background: bittorrent-ts daemon stop'));
  return signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : EXIT.ok;
}

export const dashboardCommand: Command = {
  name: 'dashboard',
  aliases: ['dash'],
  summary: ['dashboard', 'Watch every torrent live, full screen (also: dash)'],
  usage: `Usage: bittorrent-ts dashboard [options]

A live, full-screen view of every torrent in your library. Leaving it with
q or Ctrl+C doesn't stop anything: the daemon keeps downloading and
seeding in the background. Enter on a torrent shows everything about it:
files, peers, trackers and pieces. a adds a torrent, p pauses or resumes
one, d removes one (keeping its files unless you say otherwise), o shows
where it's saved, and , opens the settings. Press ? in the dashboard to see every key. Running
bittorrent-ts with nothing else opens it too. The daemon is started if it
isn't running.

Options:
  --no-start           Don't start the daemon; fail if it isn't running
${COMMON_USAGE}
`,
  // `--start` is what it does anyway, since Story 51: accepted for scripts that give it.
  options: { start: { type: 'boolean' }, 'no-start': { type: 'boolean' } },
  async run(ctx) {
    if (ctx.positionals.length > 0) throw new CommandUsageError(`"dashboard" takes no arguments`);
    if (ctx.values['start'] === true && ctx.values['no-start'] === true) throw new CommandUsageError('Give --start or --no-start, not both');
    if (!canShowDashboard(ctx)) {
      ctx.err(`${ctx.errTheme.error('Error:')} The dashboard needs a terminal. To list your torrents, use: bittorrent-ts list`);
      return EXIT.usage;
    }
    return showDashboard(ctx);
  },
};
