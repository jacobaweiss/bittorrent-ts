import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { CLIENT_VERSION } from './version';
import { errorMessage, FAILURE_CODES, failureCode, FailureCode } from './errors';

/**
 * The control socket: commands and the dashboard talk to the daemon over it.
 * One JSON object per line. Requests carry `id`, `method` and `params`;
 * answers the same `id` and `result` or `error`; events from subscriptions
 * `event` and no `id`. The first exchange is always `hello`.
 */
export const PROTOCOL_VERSION = 1;
/** A longer line closes the connection. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** macOS allows 104 bytes in a socket path, Linux 108. */
const MAX_SOCKET_PATH = 100;

/** Where the daemon of state directory `home` listens. */
export function socketPath(home: string, platform: NodeJS.Platform = process.platform): string {
  const id = crypto.createHash('sha1').update(path.resolve(home)).digest('hex').slice(0, 16);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\bittorrent-ts-${id}`;
  }
  const inHome = path.join(home, 'control.sock');
  return Buffer.byteLength(inHome) <= MAX_SOCKET_PATH ? inHome : path.join(fallbackSocketDir(), `${id}.sock`);
}

/** For state directories whose socket path would be too long. Only this user can open it. */
function fallbackSocketDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `bittorrent-ts-${uid}`);
}

/**
 * Makes sure `dir` is a real directory that only this user can open. It may
 * be in a shared temporary directory, where someone else could have made it
 * first to listen in.
 */
async function privateDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`${dir} is not a directory of this user; remove it`);
  }
  await fs.chmod(dir, 0o700);
}

export type ErrorCode = 'bad-request' | 'unknown-method' | 'not-found' | 'ambiguous' | 'exists' | 'invalid' | 'protocol' | 'failed';

/** An error a handler throws to send `code` and `message` back. */
export class ControlError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** What kind of failure it is, for the client to explain (`errorWords`). */
    readonly failure?: FailureCode,
  ) {
    super(message);
  }
}

/** One connected client, as a handler sees it. */
export interface Connection {
  /** Sends an event, unless the client has gone or is too slow. */
  send(event: string, data: unknown): void;
  /** Called when the client goes away. */
  onClose(listener: () => void): void;
}

export type Handler = (params: Record<string, unknown>, connection: Connection) => unknown;

export interface ServerOptions {
  handlers: Record<string, Handler>;
  /** What `hello` answers, besides the protocol and version. */
  hello: () => Record<string, unknown>;
  /** A client that has this much unsent is disconnected. Default 4 MiB. */
  maxBufferedBytes?: number;
}

/** Splits a stream into lines, refusing overlong ones. */
function lineReader(socket: net.Socket, onLine: (line: string) => void, onTooLong: () => void): void {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.trim() !== '') onLine(line);
      if (socket.destroyed) return;
    }
    if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) {
      buffered = '';
      onTooLong();
    }
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export class ControlServer {
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();

  private constructor(
    server: net.Server,
    readonly path: string,
  ) {
    this.server = server;
  }

  /**
   * Listens at `socketPath`. The caller must hold the state directory's lock,
   * so a socket file already there is a dead daemon's and is replaced.
   */
  static async listen(socketPathname: string, options: ServerOptions): Promise<ControlServer> {
    const isPipe = socketPathname.startsWith('\\\\');
    if (!isPipe) {
      await privateDirectory(path.dirname(socketPathname));
      await fs.rm(socketPathname, { force: true });
    }
    let instance: ControlServer | undefined;
    const server = net.createServer((socket) => instance?.accept(socket, options));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPathname, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (!isPipe) {
      await fs.chmod(socketPathname, 0o600);
    }
    instance = new ControlServer(server, socketPathname);
    return instance;
  }

  private accept(socket: net.Socket, options: ServerOptions): void {
    this.sockets.add(socket);
    const closeListeners: Array<() => void> = [];
    let greeted = false;
    const maxBuffered = options.maxBufferedBytes ?? 4 * 1024 * 1024;
    const write = (message: unknown): void => {
      if (socket.destroyed) return;
      if (socket.writableLength > maxBuffered) {
        socket.destroy(); // too slow to keep up; don't let its backlog grow without end
        return;
      }
      socket.write(`${JSON.stringify(message)}\n`);
    };
    const connection: Connection = {
      send: (event, data) => write({ event, data }),
      onClose: (listener) => closeListeners.push(listener),
    };
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.sockets.delete(socket);
      closeListeners.splice(0).forEach((listener) => listener());
    });
    lineReader(
      socket,
      (line) => {
        let request: unknown;
        try {
          request = JSON.parse(line);
        } catch {
          write({ id: null, error: { code: 'bad-request', message: 'Not JSON' } });
          return;
        }
        if (!isRecord(request) || typeof request['method'] !== 'string') {
          write({ id: isRecord(request) ? (request['id'] ?? null) : null, error: { code: 'bad-request', message: 'Not a request' } });
          return;
        }
        const id = request['id'] ?? null;
        const method = request['method'];
        const params = isRecord(request['params']) ? request['params'] : {};
        if (method === 'hello') {
          if (params['protocol'] !== PROTOCOL_VERSION) {
            write({
              id,
              error: {
                code: 'protocol',
                message: `The daemon speaks protocol ${PROTOCOL_VERSION} (${CLIENT_VERSION}), this command ${String(params['protocol'])}. Restart the daemon: bittorrent-ts daemon stop, then bittorrent-ts daemon start`,
              },
            });
            socket.end();
            return;
          }
          greeted = true;
          write({ id, result: { protocol: PROTOCOL_VERSION, version: CLIENT_VERSION, ...options.hello() } });
          return;
        }
        if (!greeted) {
          write({ id, error: { code: 'protocol', message: 'Say hello first' } });
          socket.end();
          return;
        }
        const handler = Object.hasOwn(options.handlers, method) ? options.handlers[method] : undefined;
        if (!handler) {
          write({ id, error: { code: 'unknown-method', message: `Unknown method "${method}"` } });
          return;
        }
        void (async () => {
          try {
            const result = await handler(params, connection);
            write({ id, result: result ?? null });
          } catch (err) {
            const code: ErrorCode = err instanceof ControlError ? err.code : 'failed';
            const failure = failureCode(err);
            write({ id, error: { code, message: errorMessage(err), ...(failure !== undefined && { failure }) } });
          }
        })();
      },
      () => {
        write({ id: null, error: { code: 'bad-request', message: 'Line too long' } });
        socket.destroy();
      },
    );
  }

  /** Stops listening, disconnects every client, and removes the socket file. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.sockets.forEach((socket) => socket.destroy());
    await closed;
    if (!this.path.startsWith('\\\\')) {
      await fs.rm(this.path, { force: true });
    }
  }
}

/** There's no daemon to talk to. */
export class NotRunningError extends Error {
  constructor(home: string) {
    super(`The daemon isn't running (state directory ${home})`);
  }
}

/** The daemon answered with an error. */
export class RemoteError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly failure?: FailureCode,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/** A connection to the daemon. */
export class ControlClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<(event: string, data: unknown) => void>();
  private readonly closeListeners = new Set<() => void>();
  /** What the daemon said in `hello`. */
  info: Record<string, unknown> = {};

  private constructor(private readonly socket: net.Socket) {
    lineReader(
      socket,
      (line) => this.receive(line),
      () => socket.destroy(),
    );
    socket.on('error', () => undefined);
    socket.on('close', () => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('The daemon closed the connection'));
      }
      this.pending.clear();
      this.closeListeners.forEach((listener) => listener());
    });
  }

  /** Connects to the daemon of `home` and says hello; throws `NotRunningError` if none answers. */
  static async connect(home: string, { timeoutMs = 10_000 }: { timeoutMs?: number } = {}): Promise<ControlClient> {
    const target = socketPath(home);
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(target);
      const timer = setTimeout(() => {
        s.destroy();
        reject(new NotRunningError(home));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK', 'EPIPE'].includes(err.code ?? '') ? new NotRunningError(home) : err);
      });
    });
    const client = new ControlClient(socket);
    try {
      client.info = (await client.call('hello', { protocol: PROTOCOL_VERSION, version: CLIENT_VERSION }, timeoutMs)) as Record<string, unknown>;
    } catch (err) {
      client.close();
      throw err;
    }
    return client;
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message['event'] === 'string') {
      this.eventListeners.forEach((listener) => listener(message['event'] as string, message['data']));
      return;
    }
    const id = message['id'];
    const pending = typeof id === 'number' ? this.pending.get(id) : undefined;
    if (!pending || typeof id !== 'number') return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    const error = message['error'];
    if (isRecord(error)) {
      pending.reject(new RemoteError((error['code'] as ErrorCode) ?? 'failed', String(error['message']), FAILURE_CODES.find((f) => f === error['failure'])));
    } else {
      pending.resolve(message['result']);
    }
  }

  /** Sends a request and waits for its answer. */
  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    if (this.socket.destroyed) {
      return Promise.reject(new Error('The daemon closed the connection'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The daemon didn't answer "${method}" within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /** Subscribes to `topics` and calls `listener` with each event. Ends with the connection. */
  async subscribe(topics: Array<'torrents' | 'torrent' | 'log'>, listener: (event: string, data: unknown) => void, params: Record<string, unknown> = {}): Promise<void> {
    this.onEvent(listener);
    await this.call('subscribe', { ...params, topics });
  }

  /** Listens to events from subscriptions. Returns a function that stops listening. */
  onEvent(listener: (event: string, data: unknown) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  get closed(): boolean {
    return this.socket.destroyed;
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Whether a daemon answers for `home`. */
export async function isDaemonRunning(home: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const client = await ControlClient.connect(home, { timeoutMs });
    client.close();
    return true;
  } catch (err) {
    return err instanceof RemoteError; // it answered, but speaks another protocol
  }
}
