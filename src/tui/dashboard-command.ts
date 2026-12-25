import { Command, CommandContext, COMMON_USAGE, CommandUsageError, confirm, EXIT } from '../command-types';
import { isDaemonRunning, NotRunningError } from '../control';
import { startDaemon } from '../daemon';
import { isRunning } from '../torrent-rows';
import { stateCounts } from '../wording';
import { runDashboard } from './dashboard-app';
import { TerminalOutput } from './screen';

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/** Whether the dashboard can take over this terminal: keys to read, a screen to draw on. */
export function canShowDashboard(ctx: CommandContext): boolean {
  const { stdin, stdout, env = process.env } = ctx.io;
  return stdout.isTTY === true && stdin?.isTTY === true && stdin.setRawMode !== undefined && env['TERM'] !== 'dumb';
}

/**
 * Makes sure the daemon runs: starts it with `--start`, refuses with
 * `--no-start`, and otherwise asks. False if the user said no.
 */
export async function ensureDaemonFor(ctx: CommandContext): Promise<boolean> {
  if (await isDaemonRunning(ctx.home)) return true;
  if (ctx.values['no-start'] === true) throw new NotRunningError(ctx.home);
  if (ctx.values['start'] !== true && !(await confirm(ctx, 'Daemon not running. Start it?', 'yes'))) return false;
  await startDaemon(ctx.home);
  return true;
}

/** Opens the dashboard until the user leaves it, then says that the torrents carry on. */
export async function showDashboard(ctx: CommandContext): Promise<number> {
  const { io, theme } = ctx;
  const { torrents, signal } = await runDashboard({
    home: ctx.home,
    input: io.stdin as NonNullable<typeof io.stdin>,
    output: io.stdout as unknown as TerminalOutput,
    theme,
  });
  if (signal === 'SIGHUP') return 128 + 1; // the terminal is gone: nobody to tell
  // Queued torrents carry on too: they start in the background as slots free up.
  const running = torrents.filter((t) => isRunning(t) || t.state === 'queued');
  const what = running.length > 0 ? `Your torrents carry on in the background (${stateCounts(running)}).` : 'The daemon carries on in the background.';
  ctx.out(`${what} ${theme.dim('To stop the daemon: bittorrent-ts daemon stop')}`);
  return signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : EXIT.ok;
}

export const dashboardCommand: Command = {
  name: 'dashboard',
  aliases: ['dash'],
  summary: ['dashboard', 'Watch every torrent live, full screen (also: dash)'],
  usage: `Usage: bittorrent-ts dashboard [options]

A live, full-screen view of every torrent in your library. Leaving it with
q, Esc or Ctrl+C doesn't stop anything: the daemon keeps downloading and
seeding in the background. Enter on a torrent shows everything about it:
files, peers, trackers and pieces. a adds a torrent, p pauses or resumes
one, d removes one (keeping its files unless you say otherwise), and o shows
where it's saved. Press ? in the dashboard to see every key. Running
bittorrent-ts with nothing else opens it too.

Options:
  --start              Start the daemon without asking if it isn't running
  --no-start           Don't start the daemon; fail if it isn't running
${COMMON_USAGE}
`,
  options: { start: { type: 'boolean' }, 'no-start': { type: 'boolean' } },
  async run(ctx) {
    if (ctx.positionals.length > 0) throw new CommandUsageError(`"dashboard" takes no arguments`);
    if (ctx.values['start'] === true && ctx.values['no-start'] === true) throw new CommandUsageError('Give --start or --no-start, not both');
    if (!canShowDashboard(ctx)) {
      ctx.err(`${ctx.errTheme.error('Error:')} The dashboard needs a terminal. To list your torrents, use: bittorrent-ts list`);
      return EXIT.usage;
    }
    if (!(await ensureDaemonFor(ctx))) {
      ctx.out(`Nothing started. To see your torrents as last saved, use: ${ctx.theme.download('bittorrent-ts list')}`);
      return EXIT.ok;
    }
    return showDashboard(ctx);
  },
};
