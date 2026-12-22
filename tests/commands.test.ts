/** Subcommands (Story 37) and the daemon as a background process. */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { main, USAGE } from '../src/cli';
import { suggestCommand } from '../src/commands';
import { captureIO } from './helpers/io';

let dir: string;
let home: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-cmd-'));
  home = path.join(dir, 'home');
  await fs.mkdir(home);
  // Never touch the network or a real router from tests.
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ port: 0, udp: false }));
});

afterEach(async () => {
  await main(['daemon', 'stop', '--home', home], captureIO());
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const io = captureIO();
  const code = await main(args, io);
  return { code, out: io.out(), err: io.err() };
}

describe('dispatch and help', () => {
  it('lists the commands in --help, and shows each one with help <command>', async () => {
    expect(USAGE).toContain('daemon start|stop|status');
    const { code, out } = await run(['help', 'daemon']);
    expect(code).toBe(0);
    expect(out).toMatch(/^Usage: bittorrent-ts daemon start\|stop\|status\|run/);
    expect((await run(['daemon', '--help'])).out).toBe(out);
    expect((await run(['help'])).out).toBe(USAGE);
  });

  it('suggests a command for a mistyped word that is not a file', async () => {
    expect(suggestCommand('deamon')).toBe('daemon');
    expect(suggestCommand('xyzzy')).toBeUndefined();
    const { code, err } = await run(['deamon']);
    expect(code).toBe(1);
    expect(err).toMatch(/^Error: No such file or command "deamon"\. Did you mean "bittorrent-ts daemon"\?/);
    expect((await run(['help', 'deamon'])).err).toMatch(/No command "deamon"\. Did you mean "daemon"\?/);
  });

  it('exits 2 with the command named on a usage error', async () => {
    const { code, err } = await run(['daemon', '--bogus', '--home', home]);
    expect(code).toBe(2);
    expect(err).toMatch(/Unknown option '--bogus'[\s\S]*Run "bittorrent-ts help daemon" for usage\./);
    expect((await run(['daemon', 'restart', '--home', home])).err).toMatch(/Unknown daemon command "restart"/);
    expect((await run(['daemon', '--home', home])).code).toBe(2);
  });

  it('checks number options as the download command does', async () => {
    for (const [flag, bad, message] of [
      ['--port', '65536', /Invalid port "65536"/],
      ['--upload-limit', '99999999999999999', /Invalid upload limit/], // too large to count in bytes
      ['--peer-timeout', '0', /Invalid peer timeout "0"/],
    ] as const) {
      const { code, err } = await run(['daemon', 'start', flag, bad, '--home', home]);
      expect(code).toBe(2);
      expect(err).toMatch(message);
    }
  });
});

describe('daemon start, status, and stop', () => {
  it('starts once in the background, reports its status, and stops cleanly', async () => {
    expect(await run(['daemon', 'status', '--home', home])).toMatchObject({ code: 3, out: expect.stringMatching(/isn't running/) });

    const started = await run(['daemon', 'start', '--home', home]);
    expect(started).toMatchObject({ code: 0, err: '' });
    expect(started.out).toMatch(/^Daemon started \(PID \d+\)\. Log: .*daemon\.log\n$/);
    expect((await run(['daemon', 'start', '--home', home])).out).toMatch(/^The daemon is already running \(PID \d+\)\.\n$/);

    const status = await run(['daemon', 'status', '--home', home]);
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/^Daemon running \(PID \d+\) for 0:0\d\n/);
    expect(status.out).toContain('Port any · DHT off · UDP off · Port mapping off · Upload limit none');
    expect(status.out).toMatch(/Peer port {8}\d+, for every torrent\n/);

    expect(await run(['daemon', 'stop', '--home', home])).toMatchObject({ code: 0, out: expect.stringMatching(/^Daemon stopped\./) });
    expect((await fs.readdir(home)).sort()).toEqual(['config.json', 'daemon.log', 'library.json']);
    expect((await run(['daemon', 'stop', '--home', home])).out).toBe("The daemon isn't running.\n");
  }, 30_000);

  it('recovers after the daemon is killed', async () => {
    await run(['daemon', 'start', '--home', home]);
    const pid = Number(/PID (\d+)/.exec((await run(['daemon', 'status', '--home', home])).out)?.[1]);
    process.kill(pid, 'SIGKILL');
    for (let i = 0; i < 100; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } catch {
        break;
      }
    }
    expect(await fs.readdir(home)).toContain('lock'); // left behind
    expect((await run(['daemon', 'status', '--home', home])).code).toBe(3);
    expect((await run(['daemon', 'start', '--home', home])).out).toMatch(/^Daemon started/);
  }, 30_000);

  it('explains why the daemon could not start', async () => {
    await fs.writeFile(path.join(home, 'config.json'), '{"port": "six"}');
    const { code, err } = await run(['daemon', 'start', '--home', home]);
    expect(code).toBe(1);
    expect(err).toMatch(/^Error: The daemon stopped right after starting\. The end of its log:\n[\s\S]*"port" must be a whole number/);
  }, 30_000);
});
