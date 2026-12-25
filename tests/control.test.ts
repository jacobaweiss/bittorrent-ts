/** The control socket between commands and the daemon (Story 38). */
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ControlClient, ControlServer, NotRunningError, PROTOCOL_VERSION, RemoteError, socketPath } from '../src/control';
import { RunningDaemon, startDaemonHere } from '../src/daemon';
import { TorrentDetail, TorrentSummary } from '../src/summary';
import { makeTorrentFile } from './helpers/swarm';

// Each test starts a daemon; under a full parallel run that can pass Jest's 5 s default.
jest.setTimeout(20_000);

let dir: string;
let home: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-ctl-'));
  home = path.join(dir, 'home');
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  await fs.rm(dir, { recursive: true, force: true });
});

async function daemon(at = home): Promise<RunningDaemon> {
  const d = await startDaemonHere({ home: at, overrides: { port: 0, udp: false, dht: false, mapPort: false }, handleSignals: false });
  cleanups.push(() => d.shutdown());
  return d;
}

async function connect(at = home): Promise<ControlClient> {
  const client = await ControlClient.connect(at);
  cleanups.push(() => client.close());
  return client;
}

/** A `.torrent` whose tracker nobody answers: it stays paused in these tests. */
async function torrentFile(name: string): Promise<{ file: string; infoHash: string }> {
  const fixture = makeTorrentFile(crypto.randomBytes(40_000), 16384, 'http://127.0.0.1:9/announce', name);
  const file = path.join(dir, `${name}.torrent`);
  await fs.writeFile(file, fixture.file);
  return { file, infoHash: fixture.torrent.infoHash.toString('hex') };
}

function nextEvent(client: ControlClient, name: string): Promise<unknown> {
  return new Promise((resolve) => {
    const stop = client.onEvent((event, data) => {
      if (event === name) {
        stop();
        resolve(data);
      }
    });
  });
}

describe('requests', () => {
  it('answers every method', async () => {
    const d = await daemon();
    const client = await connect();
    const { file, infoHash } = await torrentFile('one.bin');
    const outputDir = path.join(dir, 'downloads');

    const added = await client.call<{ existed: boolean; summary: TorrentSummary }>('add', { source: file, outputDir, paused: true });
    expect(added).toMatchObject({ existed: false, summary: { number: 1, infoHash, state: 'paused', name: 'one.bin' } });
    expect(await client.call('add', { source: file, outputDir })).toMatchObject({ existed: true });
    expect(await client.call<TorrentSummary[]>('list')).toEqual([expect.objectContaining({ infoHash, size: 40_000 })]);

    const detail = await client.call<TorrentDetail>('get', { id: infoHash.slice(0, 6) });
    expect(detail).toMatchObject({ private: false, pieceLength: 16384, pieceCount: 3, files: [{ path: 'one.bin', size: 40_000 }], trackers: ['http://127.0.0.1:9/announce'] });
    expect(await client.call('files', { id: '1' })).toEqual({ files: 0, bytes: 0, outputPath: path.join(outputDir, 'one.bin') });
    expect(await client.call('resume', { id: '1' })).toMatchObject({ desired: 'running' });
    expect(await client.call('pause', { id: '1' })).toMatchObject({ state: 'paused' });
    expect(await client.call('setLogLevel', { level: 2 })).toEqual({ level: 2 });
    expect(await client.call('status')).toMatchObject({ pid: process.pid, counts: { paused: 1 } });
    expect(await client.call('remove', { id: '1', deleteFiles: false })).toEqual({});
    expect(d.manager.list()).toEqual([]);

    const closed = new Promise<void>((resolve) => client.onClose(resolve));
    expect(await client.call('shutdown')).toEqual({ stopping: true });
    await closed;
    await d.stopped;
  });

  it('says what was wrong with a request, and keeps the connection', async () => {
    await daemon();
    const client = await connect();
    await expect(client.call('pause', { id: 'ffff' })).rejects.toMatchObject({ code: 'not-found', message: 'No torrent "ffff" in the library' });
    await expect(client.call('fly')).rejects.toMatchObject({ code: 'unknown-method' });
    await expect(client.call('add', { source: 'relative.torrent', outputDir: dir })).rejects.toMatchObject({ code: 'bad-request' });
    await expect(client.call('add', { source: path.join(dir, 'missing.torrent'), outputDir: dir })).rejects.toThrow(
      /Could not load torrent file .*missing\.torrent": file not found/,
    );
    expect(await client.call('list')).toEqual([]);
  });

  it('answers bad JSON with an error, and refuses a client of another protocol version', async () => {
    await daemon();
    const raw = net.connect(socketPath(home));
    cleanups.push(() => void raw.destroy());
    const lines: string[] = [];
    raw.setEncoding('utf8');
    raw.on('data', (d: string) => lines.push(...d.split('\n').filter(Boolean)));
    const closed = new Promise<void>((resolve) => raw.on('close', () => resolve()));
    raw.write('this is not json\n');
    raw.write(`${JSON.stringify({ id: 1, method: 'hello', params: { protocol: PROTOCOL_VERSION + 1 } })}\n`);
    await closed;
    expect(JSON.parse(lines[0] as string)).toMatchObject({ error: { code: 'bad-request', message: 'Not JSON' } });
    expect(JSON.parse(lines[1] as string)).toMatchObject({ id: 1, error: { code: 'protocol', message: expect.stringMatching(/Restart the daemon/) } });
  });

  it('is open only to this user, and reports when no daemon is running', async () => {
    await expect(ControlClient.connect(home, { timeoutMs: 1000 })).rejects.toThrow(NotRunningError);
    await daemon();
    if (process.platform !== 'win32') {
      expect((await fs.stat(socketPath(home))).mode & 0o777).toBe(0o600);
    }
  });

  it('moves the socket out of a state directory whose path is too long', async () => {
    const deep = path.join(dir, 'a-rather-long-directory-name-'.repeat(4), 'home');
    expect(socketPath(deep, 'darwin').startsWith(path.join(os.tmpdir(), 'bittorrent-ts-'))).toBe(true);
    await daemon(deep);
    const client = await connect(deep);
    expect(await client.call('list')).toEqual([]);
  });
});

describe('subscriptions', () => {
  it('sends the list at once, then added and removed as they happen', async () => {
    const d = await daemon();
    const client = await connect();
    const first = nextEvent(client, 'torrents');
    await client.subscribe(['torrents'], () => undefined);
    expect(await first).toEqual([]);

    const { file, infoHash } = await torrentFile('one.bin');
    const added = nextEvent(client, 'added');
    const listed = nextEvent(client, 'torrents');
    await d.manager.add({ source: file, outputDir: dir, paused: true });
    expect(await added).toEqual({ infoHash });
    expect(await listed).toEqual([expect.objectContaining({ infoHash, state: 'paused' })]);

    const removed = nextEvent(client, 'removed');
    await d.manager.remove(infoHash, false);
    expect(await removed).toEqual({ infoHash });
  });

  it('sends one torrent’s detail, and log lines at the chosen level', async () => {
    const d = await daemon();
    const { file, infoHash } = await torrentFile('one.bin');
    await d.manager.add({ source: file, outputDir: dir, paused: true });
    const client = await connect();
    const detail = nextEvent(client, 'torrent');
    await client.subscribe(['torrent'], () => undefined, { id: '1' });
    expect(await detail).toMatchObject({ infoHash, files: [{ path: 'one.bin' }] });

    const logs = await connect();
    const lines: Array<{ level: string; message: string }> = [];
    await logs.subscribe(['log'], (event, data) => event === 'log' && lines.push(data as never), { level: 'warning' });
    await d.manager.resume(infoHash); // logs "Resumed" (info), which this level leaves out
    await d.manager.pause(infoHash);
    const warning = { level: 'warning' as const, message: 'something is wrong' };
    d.log.write(warning.level, warning.message);
    // The torrent may have warned about its tracker first, if it ran long enough.
    while (!lines.some((l) => l.message === warning.message)) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lines.every((l) => l.level === 'warning')).toBe(true);
  });

  it('drops a subscriber that stops reading, and keeps serving others', async () => {
    let dropped: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => (dropped = resolve));
    const server = await ControlServer.listen(path.join(dir, 'flood.sock'), {
      hello: () => ({}),
      maxBufferedBytes: 64 * 1024,
      handlers: {
        flood: (_params, connection) => {
          const timer = setInterval(() => {
            for (let i = 0; i < 20; i += 1) connection.send('data', 'x'.repeat(10_000));
          }, 5);
          connection.onClose(() => {
            clearInterval(timer);
            dropped();
          });
          return {};
        },
        ping: () => 'pong',
      },
    });
    cleanups.push(() => server.close());
    const slow = net.connect(path.join(dir, 'flood.sock'));
    cleanups.push(() => void slow.destroy());
    slow.on('error', () => undefined);
    slow.write(`${JSON.stringify({ id: 1, method: 'hello', params: { protocol: PROTOCOL_VERSION } })}\n`);
    slow.write(`${JSON.stringify({ id: 2, method: 'flood' })}\n`);
    slow.pause();
    await closed;

    const fast = net.connect(path.join(dir, 'flood.sock'));
    cleanups.push(() => void fast.destroy());
    fast.setEncoding('utf8');
    let received = '';
    fast.on('data', (d: string) => (received += d));
    fast.write(`${JSON.stringify({ id: 1, method: 'hello', params: { protocol: PROTOCOL_VERSION } })}\n`);
    fast.write(`${JSON.stringify({ id: 2, method: 'ping' })}\n`);
    await new Promise<void>((resolve) => {
      const check = setInterval(() => received.includes('pong') && (clearInterval(check), resolve()), 10);
    });
    expect(received).toContain('"result":"pong"');
  });
});

describe('RemoteError', () => {
  it('carries the code the daemon sent', () => {
    expect(new RemoteError('ambiguous', 'x').code).toBe('ambiguous');
  });
});
