import {
  formatBytes,
  formatDuration,
  formatProgressLine,
  formatSpeed,
  main,
  parseCliArgs,
  PeerFailureSummary,
  ProgressDisplay,
  USAGE,
  UsageError,
} from '../src/cli';
import { ClientProgress } from '../src/client';
import { createTheme } from '../src/theme';
import { captureIO } from './helpers/io';

describe('parseCliArgs', () => {
  it('parses --peer-timeout in seconds and rejects bad values', () => {
    expect(parseCliArgs(['f.torrent', '--peer-timeout', '90'])).toMatchObject({ peerTimeout: 90 });
    expect(parseCliArgs(['f.torrent', '--peer-timeout=1'])).toMatchObject({ peerTimeout: 1 });
    for (const bad of ['0', '-5', '1.5', 'soon', '']) {
      expect(() => parseCliArgs(['f.torrent', `--peer-timeout=${bad}`])).toThrow(/Invalid peer timeout/);
    }
  });

  it('parses a torrent path with defaults', () => {
    expect(parseCliArgs(['file.torrent'])).toEqual({
      help: false,
      verbose: 0,
      color: true,
      plain: false,
      port: 6881,
      dht: true,
      udp: true,
      mapPort: true,
      keep: true,
      seed: false,
      sources: ['file.torrent'],
    });
  });

  it('parses short and long options', () => {
    expect(parseCliArgs(['-o', 'out.iso', '-p', '7000', '-v', 'a.torrent'])).toEqual({
      help: false,
      verbose: 1,
      color: true,
      plain: false,
      port: 7000,
      dht: true,
      udp: true,
      mapPort: true,
      keep: true,
      seed: false,
      sources: ['a.torrent'],
      out: 'out.iso',
    });
    expect(parseCliArgs(['a.torrent', '--out=dir/', '--port', '1'])).toMatchObject({ out: 'dir/', port: 1 });
  });

  it('still accepts short options with attached values', () => {
    expect(parseCliArgs(['a.torrent', '-odir/x.iso', '-p6999'])).toMatchObject({ out: 'dir/x.iso', port: 6999 });
    expect(parseCliArgs(['a.torrent', '-o', 'ut=weird-but-explicit.iso'])).toMatchObject({
      out: 'ut=weird-but-explicit.iso',
    });
  });

  it('parses the DHT options and port 0', () => {
    expect(parseCliArgs(['a.torrent', '--no-dht', '-p', '0'])).toMatchObject({ dht: false, port: 0 });
    expect(
      parseCliArgs(['a.torrent', '--dht-bootstrap', 'one.example:1', '--dht-bootstrap=127.0.0.1:2']),
    ).toMatchObject({ dht: true, dhtBootstrap: ['one.example:1', '127.0.0.1:2'] });
  });

  it('keeps UDP trackers with --no-dht, and turns off both with --no-udp', () => {
    expect(parseCliArgs(['a.torrent', '--no-dht'])).toMatchObject({ dht: false, udp: true, mapPort: true });
    expect(parseCliArgs(['a.torrent', '--no-udp'])).toMatchObject({ dht: false, udp: false, mapPort: false });
    expect(parseCliArgs(['a.torrent', '--no-port-mapping'])).toMatchObject({ dht: true, udp: true, mapPort: false });
  });

  it('turns off keeping partial downloads with --no-keep', () => {
    expect(parseCliArgs(['a.torrent', '--no-keep'])).toMatchObject({ keep: false });
  });

  it('parses the upload options', () => {
    expect(parseCliArgs(['a.torrent', '--upload-limit', '500', '--seed'])).toMatchObject({ uploadLimit: 500, seed: true });
    expect(parseCliArgs(['a.torrent', '--upload-limit=0'])).toMatchObject({ uploadLimit: 0, seed: false });
    for (const bad of ['-1', '1.5', 'fast', '']) {
      expect(() => parseCliArgs(['a.torrent', `--upload-limit=${bad}`])).toThrow(/Invalid upload limit/);
    }
    expect(() => parseCliArgs(['a.torrent', '--seed', '--upload-limit', '0'])).toThrow(/--seed cannot be used/);
  });

  it('takes several torrents', () => {
    expect(parseCliArgs(['a.torrent', '-p', '7000', 'magnet:?xt=urn:btih:' + 'a'.repeat(40)]).sources).toEqual(['a.torrent', 'magnet:?xt=urn:btih:' + 'a'.repeat(40)]);
  });

  it('counts -v', () => {
    expect(parseCliArgs(['a.torrent', '-vv']).verbose).toBe(2);
    expect(parseCliArgs(['a.torrent', '-v', '--verbose', '-v']).verbose).toBe(2);
  });

  it('allows --help without a torrent path', () => {
    expect(parseCliArgs(['--help']).help).toBe(true);
    expect(parseCliArgs(['-h', 'x.torrent']).help).toBe(true);
  });

  it.each([
    [[], /Missing <torrent-file>/],
    [['a.torrent', 'magnet:?xt=nope'], /magnet/i],
    [['a.torrent', '--bogus'], /bogus/],
    [['a.torrent', '-p', '-1'], /Invalid port|argument is ambiguous/],
    [['a.torrent', '--dht-bootstrap', 'nowhere'], /--dht-bootstrap: Invalid address "nowhere"/],
    [['a.torrent', '-p', '65536'], /Invalid port/],
    [['a.torrent', '-p', '12.5'], /Invalid port/],
    [['a.torrent', '-p', 'abc'], /Invalid port/],
    [['a.torrent', '-o'], /out/],
    [['a.torrent', '-o', ''], /--out must not be empty/],
    [['a.torrent', '-out=file.iso'], /"-out=file\.iso" was read as "-o ut=file\.iso"\. Use "--out=file\.iso" or "-o file\.iso"/],
    [['a.torrent', '-port=6881'], /"-port=6881" was read as "-p ort=6881"\. Use "--port=6881" or "-p 6881"/],
  ])('rejects %j', (argv, pattern) => {
    expect(() => parseCliArgs(argv)).toThrow(UsageError);
    expect(() => parseCliArgs(argv)).toThrow(pattern);
  });
});

describe('formatting', () => {
  it('formats bytes with binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KiB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MiB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GiB');
  });

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(5_400)).toBe('0:05');
    expect(formatDuration(754_000)).toBe('12:34');
    expect(formatDuration(3_723_000)).toBe('1:02:03');
  });

  it('formats speed', () => {
    expect(formatSpeed(2048)).toBe('2.0 KiB/s');
  });

  it('formats a progress line with percentage, sizes, speed, ETA, and peers', () => {
    const progress: ClientProgress = {
      completedPieces: 1,
      totalPieces: 4,
      downloadedBytes: 1024 * 1024,
      totalBytes: 4 * 1024 * 1024,
      activePeers: 3,
      uploadedBytes: 0,
    };
    expect(formatProgressLine(progress, 1024 * 1024)).toBe(
      '[#####...............]  25.0%  1.0 MiB / 4.0 MiB  1.0 MiB/s  ETA 0:03  3 peers',
    );
    expect(formatProgressLine({ ...progress, downloadedBytes: progress.totalBytes - 1 }, 0)).toMatch(/^\[#{19}\.\] +99\.9%/);
    expect(formatProgressLine({ ...progress, activePeers: 1 }, 0)).toContain('ETA --:--  1 peer');
    expect(formatProgressLine({ ...progress, uploadedBytes: 2048 }, 0)).toMatch(/3 peers  uploaded 2\.0 KiB$/);
    expect(formatProgressLine({ ...progress, uploadedBytes: 2048, seeding: true }, 1024)).toBe(
      'Seeding: uploaded 2.0 KiB  1.0 KiB/s  3 peers',
    );
  });

  it('uses a colored bar on a terminal', () => {
    const progress = { completedPieces: 1, totalPieces: 4, downloadedBytes: 1024, totalBytes: 4096, activePeers: 3, uploadedBytes: 0 };
    const line = formatProgressLine(progress, 1024, createTheme(true));
    expect(line).toContain(`\x1b[36m${'━'.repeat(5)}\x1b[39m\x1b[2m${'─'.repeat(15)}`);
    expect(line.replace(/\x1b\[\d+m/g, '')).toContain(' 25.0%  1.0 KiB / 4.0 KiB  1.0 KiB/s  ETA 0:03  3 peers');
  });

  it('says when it is waiting for peers and when the next announce is due', () => {
    const waiting = { completedPieces: 0, totalPieces: 4, downloadedBytes: 0, totalBytes: 4096, activePeers: 0, uploadedBytes: 0 };
    expect(formatProgressLine({ ...waiting, nextAnnounceInMs: 42_000 }, 0)).toMatch(
      /ETA --:--  waiting for peers \(next announce in 0:42\)$/,
    );
    expect(formatProgressLine(waiting, 0)).toMatch(/0 peers$/); // nothing scheduled: plain count
    expect(formatProgressLine({ ...waiting, activePeers: 2, nextAnnounceInMs: 5000 }, 0)).toMatch(/2 peers$/);
  });
});

describe('ProgressDisplay', () => {
  const progressAt = (bytes: number): ClientProgress => ({
    completedPieces: 0,
    totalPieces: 10,
    downloadedBytes: bytes,
    totalBytes: 10_000,
    activePeers: 2,
    uploadedBytes: 0,
  });

  it('throttles updates and rewrites one line on a TTY', () => {
    let now = 0;
    const writes: string[] = [];
    const display = new ProgressDisplay({ write: (s) => writes.push(s), isTTY: true, now: () => now });

    display.update(progressAt(0));
    now = 100;
    display.update(progressAt(1000)); // throttled
    now = 600;
    display.update(progressAt(2000));
    expect(writes).toHaveLength(2);
    expect(writes.every((w) => w.startsWith('\r\x1b[2K'))).toBe(true);

    now = 700;
    display.update(progressAt(10_000)); // throttled, but shown by finish()
    display.finish();
    expect(writes.at(-2)).toContain('100.0%');
    expect(writes.at(-1)).toBe('\n');
  });

  it('prints whole lines at a slower default rate when not a TTY', () => {
    let now = 0;
    const writes: string[] = [];
    const display = new ProgressDisplay({ write: (s) => writes.push(s), isTTY: false, now: () => now });
    for (now = 0; now <= 10_000; now += 500) {
      display.update(progressAt(now));
    }
    expect(writes).toHaveLength(3); // t = 0, 5000, 10000
    expect(writes.every((w) => w.endsWith('\n') && !w.includes('\r'))).toBe(true);
    display.finish();
    expect(writes).toHaveLength(3); // nothing new to show, no stray newline
  });

  it('shows the line again below something else that was printed', () => {
    const writes: string[] = [];
    const write = (s: string) => void writes.push(s);
    const display = new ProgressDisplay({ write, isTTY: true, now: () => 0 });
    display.interrupt(() => write('early\n'));
    expect(writes.splice(0)).toEqual(['early\n']);
    display.update(progressAt(0));
    const [line] = writes.splice(0);
    display.interrupt(() => write('log\n'));
    expect(writes).toEqual(['\r\x1b[2K', 'log\n', line]);
  });

  it('computes speed over a moving window', () => {
    let now = 0;
    const display = new ProgressDisplay({ write: () => undefined, isTTY: true, now: () => now });
    display.update(progressAt(0));
    now = 1000;
    display.update(progressAt(1000));
    expect(display.speed()).toBe(1000);
    now = 20_000;
    display.update(progressAt(2000)); // old samples age out
    now = 21_000;
    display.update(progressAt(5000));
    expect(display.speed()).toBe(3000);
  });

  it('writes nothing if no progress was ever reported', () => {
    const writes: string[] = [];
    new ProgressDisplay({ write: (s) => writes.push(s), isTTY: true }).finish();
    expect(writes).toEqual([]);
  });
});

describe('PeerFailureSummary', () => {
  it('reports the number of failures once per interval, and the rest at the end', () => {
    jest.useFakeTimers();
    try {
      const lines: string[] = [];
      const summary = new PeerFailureSummary((line) => lines.push(line));
      summary.flush();
      for (let i = 0; i < 12; i += 1) summary.add();
      jest.advanceTimersByTime(29_000);
      expect(lines).toEqual([]);
      jest.advanceTimersByTime(60_000);
      expect(lines).toEqual(['12 peer connections failed in the last 30 s (normal in a large swarm; -vv lists them)']);
      summary.add();
      summary.flush();
      expect(lines[1]).toMatch(/^1 peer connection failed in the last 1 s/);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('main', () => {
  it('prints usage to stdout and exits 0 for --help', async () => {
    const io = captureIO();
    await expect(main(['--help'], io)).resolves.toBe(0);
    expect(io.out()).toBe(USAGE);
    expect(io.err()).toBe('');
  });

  it('colors the output only on a terminal, and not with --no-color', async () => {
    const help = async (args: string[], isTTY: boolean) => {
      const io = { ...captureIO(isTTY), forceColor: true, env: { TERM: 'xterm-256color' } };
      await main(args, io);
      return io.out();
    };
    const colored = await help(['--help'], true);
    expect(colored).toContain('\x1b[1mOptions:');
    expect(colored).toContain('\x1b[36m-o, --out <path>\x1b[39m');
    expect(colored.replace(/\x1b\[\d+m/g, '')).toBe(USAGE);
    expect(await help(['--help', '--no-color'], true)).toBe(USAGE);
    expect(await help(['--help'], false)).toBe(USAGE);
    const dumb = { ...captureIO(true), forceColor: true, env: { TERM: 'dumb' } };
    await main(['--help'], dumb);
    expect(dumb.out()).toBe(USAGE); // TERM=dumb wins even over a forced level
  });

  it('prints a usage error to stderr and exits 1', async () => {
    const io = captureIO();
    await expect(main([], io)).resolves.toBe(1);
    expect(io.err()).toMatch(/Error: Missing <torrent-file>[\s\S]*--help/);
    expect(io.out()).toBe('');
  });

  it('reports an unreadable torrent file and exits 1', async () => {
    const io = captureIO();
    await expect(main(['does-not-exist.torrent'], io)).resolves.toBe(1);
    expect(io.err()).toBe('Error: The .torrent file can\'t be opened. Check its name and folder.\n  Details: Could not load torrent file "does-not-exist.torrent": file not found\n');
  });

  it('removes its signal handlers when done', async () => {
    const before = process.listenerCount('SIGINT');
    await main(['does-not-exist.torrent'], captureIO());
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
