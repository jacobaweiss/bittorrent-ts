import * as fs from 'fs/promises';
import { LayoutFile, resolveInside } from './file-layout';

/**
 * A finished file as it was when the download completed (Story 44). If every
 * file still has the same size and modification time, the daemon trusts it
 * on the next start instead of hashing it all again.
 */
export interface RecordedFile {
  /** Below the torrent's root, `/`-separated; empty for a single-file torrent. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** One file of a torrent's finished output, and where it is. Padding files have none. */
export interface OutputFile {
  /** Its index in the torrent's file list. */
  index: number;
  /** As in `RecordedFile`. */
  path: string;
  /** Absolute. */
  location: string;
  length: number;
}

/** What `outputFiles` needs to know about a torrent. */
export interface OutputLayout {
  length: number;
  files?: readonly LayoutFile[];
  isMultiFile?: boolean;
}

/** The files as laid out on disk: one file of `length` bytes unless it's a multi-file torrent. */
export function layoutFiles(torrent: OutputLayout): readonly LayoutFile[] {
  return torrent.isMultiFile === true && torrent.files !== undefined ? torrent.files : [{ path: [], length: torrent.length, offset: 0 }];
}

/** Where each of a torrent's files is once finished: `outputPath` itself for a single file. */
export function outputFiles(outputPath: string, torrent: OutputLayout): OutputFile[] {
  return layoutFiles(torrent).flatMap((file, index) => {
    if (file.padding) return [];
    const location = file.path.length === 0 ? outputPath : resolveInside(outputPath, file.path);
    return [{ index, path: file.path.join('/'), location, length: file.length }];
  });
}

/** Each file's size and modification time now; `undefined` for one that isn't a regular file. */
export async function statFiles(files: readonly OutputFile[]): Promise<Array<RecordedFile | undefined>> {
  return Promise.all(
    files.map(async (file) => {
      const stat = await fs.lstat(file.location).catch(() => undefined);
      return stat?.isFile() ? { path: file.path, size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
    }),
  );
}

/** What to record once a download is complete, or `undefined` if a file isn't there after all. */
export async function recordFiles(files: readonly OutputFile[]): Promise<RecordedFile[] | undefined> {
  const now = await statFiles(files);
  return now.every((f): f is RecordedFile => f !== undefined) ? now : undefined;
}

/** Whether the files are exactly as recorded: same paths, the right sizes, and untouched since. */
export function unchangedSince(recorded: readonly RecordedFile[] | undefined, now: ReadonlyArray<RecordedFile | undefined>, files: readonly OutputFile[]): boolean {
  if (recorded === undefined || recorded.length !== files.length) return false;
  return files.every((file, i) => {
    const before = recorded[i];
    const after = now[i];
    return (
      before !== undefined &&
      after !== undefined &&
      before.path === file.path &&
      after.size === file.length &&
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs
    );
  });
}

/** Why a finished torrent whose files are gone doesn't run: short, since the list shows it under the torrent. */
export const MISSING_FILES = 'Files missing — resume to download them again';

/** A finished torrent's output is gone entirely. Nothing is recreated until the user resumes it. */
export class MissingOutputError extends Error {
  readonly failure = 'files-missing';

  constructor(readonly outputPath: string) {
    super(`Files missing from ${outputPath} — resume to download them again`);
    this.name = 'MissingOutputError';
  }
}

/** A few file names for a message: `a, b and 3 more`. */
export function nameSome(paths: readonly string[], most = 3): string {
  const shown = paths.slice(0, most).join(', ');
  return paths.length > most ? `${shown} and ${paths.length - most} more` : shown;
}
