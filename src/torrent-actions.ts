import * as path from 'path';
import { ControlClient } from './control';
import { loadSettings } from './daemon';
import { describeFileError } from './errors';
import { validateFilePaths } from './file-layout';
import { formatBytes } from './format';
import { QueueMove } from './library';
import { displayPath, ordinal, queueSlots, torrentLabel } from './list-view';
import { isMagnetLink, parseMagnetLink } from './magnet';
import { TorrentDetail, TorrentSummary } from './summary';
import { Theme } from './theme';
import { parseTorrentFile } from './torrent';
import { AddRequest, DEFAULT_SETTINGS, RemoveResult } from './torrent-manager';

/**
 * Adding, pausing, resuming and removing one torrent, and what to say about
 * it: the same steps and words for the shell commands (Story 39) and the
 * dashboard (Story 43).
 */

/** The library, through the daemon while it runs, or the library file while it doesn't. */
export interface Backend {
  /** Whether the daemon is running: whether anything is downloading. */
  readonly live: boolean;
  list(): Promise<TorrentSummary[]>;
  detail(infoHash: string): Promise<TorrentDetail>;
  add(request: AddRequest): Promise<{ summary: TorrentSummary; existed: boolean }>;
  pause(infoHash: string): Promise<TorrentSummary>;
  resume(infoHash: string): Promise<TorrentSummary>;
  /** Starts it now, ignoring the queue's limits, until it's paused (Story 45). */
  forceStart(infoHash: string): Promise<TorrentSummary>;
  move(infoHash: string, move: QueueMove): Promise<TorrentSummary>;
  recheck(infoHash: string): Promise<TorrentSummary>;
  files(infoHash: string): Promise<{ files: number; bytes: number; outputPath?: string }>;
  remove(infoHash: string, deleteFiles: boolean): Promise<RemoveResult>;
  close(): Promise<void>;
}

export function remoteBackend(client: ControlClient): Backend {
  return {
    live: true,
    list: () => client.call('list'),
    detail: (infoHash) => client.call('get', { id: infoHash }),
    add: (request) => client.call('add', { ...request }, 30_000),
    pause: (infoHash) => client.call('pause', { id: infoHash }, 30_000),
    resume: (infoHash) => client.call('resume', { id: infoHash }),
    forceStart: (infoHash) => client.call('forceStart', { id: infoHash }),
    move: (infoHash, move) => client.call('queue', { id: infoHash, move }),
    recheck: (infoHash) => client.call('recheck', { id: infoHash }, 30_000),
    files: (infoHash) => client.call('files', { id: infoHash }),
    remove: (infoHash, deleteFiles) => client.call('remove', { id: infoHash, deleteFiles }, 60_000),
    close: async () => client.close(),
  };
}

/**
 * Checks what the user gave to add, before anything is started: a magnet
 * link as it is, or a `.torrent` file, resolved against `cwd` because the
 * daemon has a directory of its own. Throws with a message to show.
 */
export async function checkSource(source: string, cwd: string): Promise<string> {
  if (isMagnetLink(source)) {
    parseMagnetLink(source);
    return source;
  }
  const file = path.resolve(cwd, source);
  const torrent = await parseTorrentFile(file).catch((err: unknown) => {
    throw new Error(`Could not load torrent file "${source}": ${describeFileError(err)}`);
  });
  if (torrent.isMultiFile) validateFilePaths(torrent.files);
  return file;
}

/** Where torrents are saved when the user doesn't say: `downloadDir` in config.json, or `cwd`. */
export async function defaultOutputDir(home: string, cwd: string): Promise<string> {
  return (await loadSettings(home).catch(() => DEFAULT_SETTINGS)).downloadDir ?? cwd;
}

/** Adds one torrent, and says what happened: added and where it's saved, or already there. */
export async function addTorrent(backend: Backend, request: AddRequest, theme: Theme): Promise<{ summary: TorrentSummary; existed: boolean; message: string }> {
  const { summary, existed } = await backend.add(request);
  if (existed) return { summary, existed, message: `Already in the library: ${torrentLabel(summary, theme)}` };
  const where = summary.outputPath !== undefined ? `saving to ${displayPath(summary.outputPath)}` : `saving into ${displayPath(summary.outputDir + path.sep)}`;
  const queued = summary.state === 'queued' && summary.queue ? theme.dim(` (queued, ${ordinal(summary.queue.position)} in line)`) : '';
  const message = `${theme.good('Added')} ${torrentLabel(summary, theme)}${request.paused === true ? theme.dim(' (paused)') : queued}, ${where}`;
  return { summary, existed, message };
}

/** Pauses `t` unless there's nothing to pause, and says which. */
export async function pauseTorrent(backend: Backend, t: TorrentSummary, theme: Theme): Promise<string> {
  if (t.state === 'done') return `${torrentLabel(t, theme)} is already done`;
  if (t.desired === 'paused') return `${torrentLabel(t, theme)} was already paused`;
  await backend.pause(t.infoHash);
  return `${theme.warning('Paused')} ${torrentLabel(t, theme)}${t.state === 'seeding' ? theme.dim(' (no longer seeding)') : ''}`;
}

/** Whether resuming `t` would do anything: it's paused, failed, or waiting for a daemon that isn't running. */
export function canResume(t: TorrentSummary, live: boolean): boolean {
  if (t.state === 'done') return false;
  // A queued torrent already wants to run: it waits for a slot.
  const running = t.desired === 'running' && t.state !== 'failed' && t.state !== 'stopped';
  return !(running && live);
}

/** What the dashboard's `p` does to `t`: resume a paused one, or try a failed one again; otherwise pause. */
export function pauseOrResume(t: Pick<TorrentSummary, 'desired' | 'state'>): 'pause' | 'resume' {
  return t.desired === 'paused' || t.state === 'failed' ? 'resume' : 'pause';
}

/** Resumes `t` unless it's complete or running, and says which. */
/**
 * Resumes `t`, or with `force` starts it whatever the queue's limits, and
 * says what happened, including where it waits if the queue is full.
 */
export async function resumeTorrent(backend: Backend, t: TorrentSummary, theme: Theme, { force = false } = {}): Promise<string> {
  const label = torrentLabel(t, theme);
  if (t.state === 'done') return `${label} is already complete`;
  if (force) {
    if (t.forced) return `${label} was already forced to start`;
    const after = await backend.forceStart(t.infoHash);
    return `${theme.good('Started')} ${torrentLabel(after, theme)}${theme.dim(", whatever the queue's limits, until you pause it")}`;
  }
  if (t.state === 'queued' && t.queue && backend.live) {
    return `${label} is waiting in the queue, ${ordinal(t.queue.position)} in line (${queueSlots(t.queue)})\n` +
      theme.dim(`To start it now anyway: bittorrent-ts resume --force ${t.number}`);
  }
  if (!canResume(t, backend.live)) return `${label} is already running`;
  const after = await backend.resume(t.infoHash);
  if (after.state === 'queued' && after.queue) {
    return `${theme.good('Resumed')} ${torrentLabel(after, theme)}; it waits in the queue, ${ordinal(after.queue.position)} in line (${queueSlots(after.queue)})`;
  }
  return `${theme.good('Resumed')} ${torrentLabel(after, theme)}`;
}

/** What deleting `t`'s files would delete, from `files`: `1.2 GiB in ~/Downloads/x`. */
export function filesToDelete(t: TorrentSummary, files: { files: number; bytes: number; outputPath?: string }, theme: Theme): string {
  return files.files === 0 ? theme.dim('nothing downloaded yet') : `${formatBytes(files.bytes)} in ${displayPath(files.outputPath ?? t.outputDir)}`;
}

/** Removes `t`, deleting its files only with `deleteFiles`, and says what became of them. */
export async function removeTorrent(backend: Backend, t: TorrentSummary, deleteFiles: boolean, theme: Theme): Promise<string> {
  const result = await backend.remove(t.infoHash, deleteFiles);
  if (result.deleted) {
    const what = result.deleted.files === 0 ? 'there were no files to delete' : `deleted its files (${formatBytes(result.deleted.bytes)})`;
    return `${theme.warning('Removed')} ${torrentLabel(t, theme)}; ${what}`;
  }
  const kept = t.doneBytes > 0 && t.outputPath !== undefined ? `; its files are still in ${displayPath(t.outputPath)}` : '';
  return `${theme.warning('Removed')} ${torrentLabel(t, theme)}${kept}`;
}
