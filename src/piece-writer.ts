import * as fs from 'fs/promises';
import * as path from 'path';
import { FileLayout, LayoutFile, resolveInside, validateFilePaths } from './file-layout';

export interface PieceWriterOptions {
  totalLength: number;
  pieceLength: number;
  /**
   * Write to `<outputPath>.part` and rename to `outputPath` on `finish()`, so
   * an interrupted download is never mistaken for a complete one. Default `true`.
   * Must be `true` for multi-file output.
   */
  usePartFile?: boolean;
  /**
   * Multi-file output: `outputPath` is the root directory and each file is
   * written at `<root>/<path...>`. Omit for a single file at `outputPath`.
   */
  files?: LayoutFile[];
  /** Most file handles kept open at once (multi-file). Default 64. */
  maxOpenFiles?: number;
}

export const PART_SUFFIX = '.part';
export const DEFAULT_MAX_OPEN_FILES = 64;
/**
 * Written into a multi-file `.part` directory so a later run knows the
 * directory is ours to delete, and never removes a user's own folder.
 */
export const PART_MARKER = '.bittorrent-ts-partial';

const lstatOrUndefined = (p: string) => fs.lstat(p).catch(() => undefined);

/**
 * Multi-file output may go only where nothing exists yet, or into an empty
 * real directory (not a symlink). Merging into existing content could clash
 * with what's there, or follow symlinks out of the download root.
 */
async function checkOutputDirectoryFree(outputPath: string): Promise<void> {
  const stat = await lstatOrUndefined(outputPath);
  if (stat === undefined) {
    return;
  }
  if (!stat.isDirectory()) {
    throw new Error(`Output path "${outputPath}" already exists and is not a directory`);
  }
  if ((await fs.readdir(outputPath)).length > 0) {
    throw new Error(`Output directory "${outputPath}" already exists and is not empty`);
  }
}

/**
 * Writes verified pieces to their exact byte offsets on disk (the Node
 * equivalent of Go's `file.WriteAt`). Pieces may arrive in any order. A piece
 * that spans file boundaries is split and written to every file it touches.
 *
 * Single-file output goes to `<outputPath>.part`; multi-file output goes into
 * a `<outputPath>.part/` directory. Call `finish()` once every piece is
 * written, or `abort()` on failure. Both close every file handle; `abort()`
 * also deletes the partial output. Calls are serialized internally.
 */
export class PieceWriter {
  private closed = false;
  /** Open handles in least-recently-used order (Map keeps insertion order). */
  private readonly handles = new Map<number, fs.FileHandle>();
  /** Files created (truncated) so far; reopened later with 'r+', never 'w'. */
  private readonly created = new Set<number>();
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly outputPath: string,
    /** The path being written: `outputPath`, or `outputPath + '.part'` (a directory for multi-file). */
    readonly writePath: string,
    private readonly layout: FileLayout,
    private readonly pieceLength: number,
    private readonly multiFile: boolean,
    private readonly maxOpenFiles: number,
  ) {}

  static async open(outputPath: string, options: PieceWriterOptions): Promise<PieceWriter> {
    const { totalLength, pieceLength, usePartFile = true, files, maxOpenFiles = DEFAULT_MAX_OPEN_FILES } = options;
    if (!Number.isInteger(totalLength) || totalLength < 0) {
      throw new RangeError(`Invalid totalLength: ${totalLength}`);
    }
    if (!Number.isInteger(pieceLength) || pieceLength <= 0) {
      throw new RangeError(`Invalid pieceLength: ${pieceLength}`);
    }
    if (!Number.isInteger(maxOpenFiles) || maxOpenFiles < 1) {
      throw new RangeError(`Invalid maxOpenFiles: ${maxOpenFiles}`);
    }
    const writePath = usePartFile ? outputPath + PART_SUFFIX : outputPath;

    if (files === undefined) {
      const layout = new FileLayout([{ path: [], length: totalLength, offset: 0 }]);
      const writer = new PieceWriter(outputPath, writePath, layout, pieceLength, false, 1);
      await fs.mkdir(path.dirname(writePath), { recursive: true });
      // 'w' creates or truncates; positional writes may then land in any order.
      writer.handles.set(0, await fs.open(writePath, 'w'));
      writer.created.add(0);
      return writer;
    }

    if (!usePartFile) {
      throw new Error('Multi-file output requires usePartFile');
    }
    const layout = new FileLayout(files);
    if (layout.totalLength !== totalLength) {
      throw new RangeError(`File lengths add up to ${layout.totalLength}, but totalLength is ${totalLength}`);
    }
    validateFilePaths(files);
    for (const file of files) {
      if (file.padding) {
        continue;
      }
      resolveInside(writePath, file.path);
      if (file.path.length === 1 && file.path[0] === PART_MARKER) {
        throw new Error(`Torrent contains a file named ${PART_MARKER}, which this client reserves`);
      }
    }
    await checkOutputDirectoryFree(outputPath);
    // A leftover partial directory is deleted only if an earlier run of this client made it.
    const leftover = await lstatOrUndefined(writePath);
    if (leftover !== undefined) {
      const ours = leftover.isDirectory() && (await lstatOrUndefined(path.join(writePath, PART_MARKER)))?.isFile();
      if (!ours) {
        throw new Error(`"${writePath}" already exists and was not created by this client; remove it or choose another --out`);
      }
      await fs.rm(writePath, { recursive: true, force: true });
    }
    await fs.mkdir(path.dirname(writePath), { recursive: true });
    await fs.mkdir(writePath);
    await fs.writeFile(path.join(writePath, PART_MARKER), '');
    return new PieceWriter(outputPath, writePath, layout, pieceLength, true, maxOpenFiles);
  }

  /** Number of file handles currently open. */
  get openFileCount(): number {
    return this.handles.size;
  }

  /** Writes `data` for piece `index` at stream offset `index * pieceLength`. */
  writePiece(index: number, data: Buffer): Promise<void> {
    return this.serialize(async () => {
      this.assertOpen();
      if (!Number.isInteger(index) || index < 0) {
        throw new RangeError(`Invalid piece index: ${index}`);
      }
      const offset = index * this.pieceLength;
      if (offset + data.length > this.layout.totalLength) {
        throw new RangeError(
          `Piece ${index} (${data.length} bytes at offset ${offset}) extends past the end of the ${this.layout.totalLength}-byte download`,
        );
      }
      for (const seg of this.layout.segments(offset, data.length)) {
        if (this.layout.files[seg.fileIndex]?.padding) {
          continue;
        }
        const handle = await this.handleFor(seg.fileIndex);
        await writeFully(handle, data.subarray(seg.rangeOffset, seg.rangeOffset + seg.length), seg.fileOffset, index);
      }
    });
  }

  /**
   * Gives every file its exact size (creating files no piece touched, such as
   * empty ones), flushes and closes them, and moves the partial output into
   * place. Call only after every piece has been written.
   *
   * If the final move fails (for example, something was created at the
   * output path during the download), the verified files are kept in
   * `writePath` and the error says so.
   */
  finish(): Promise<void> {
    return this.serialize(async () => {
      this.assertOpen();
      try {
        for (const [i, file] of this.layout.files.entries()) {
          if (file.padding) {
            continue;
          }
          const handle = await this.handleFor(i);
          await handle.truncate(file.length);
          await handle.sync();
          if (this.multiFile) {
            this.handles.delete(i);
            await handle.close();
          }
        }
      } catch (err) {
        // Incomplete data: clean up as on any other failure. (Not abort(), which waits for this call.)
        this.closed = true;
        await this.discard();
        throw err;
      }
      this.closed = true;
      await this.closeAll();
      if (this.writePath === this.outputPath) {
        return;
      }
      try {
        if (this.multiFile) {
          await checkOutputDirectoryFree(this.outputPath);
        }
        // rename() replaces an empty directory, so an empty output directory needs no special case.
        await fs.rename(this.writePath, this.outputPath);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Download complete, but it could not be moved to "${this.outputPath}" (${reason}); the files are in "${this.writePath}"`);
      }
      if (this.multiFile) {
        await fs.rm(path.join(this.outputPath, PART_MARKER), { force: true });
      }
    });
  }

  /** Closes every file and deletes the incomplete output. Safe to call more than once. */
  async abort(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.chain.catch(() => undefined); // let an in-progress write release its handle
    await this.discard();
  }

  /** Closes every handle and deletes the partial output. */
  private async discard(): Promise<void> {
    try {
      await this.closeAll();
    } finally {
      await fs.rm(this.writePath, { recursive: true, force: true });
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('PieceWriter is closed');
    }
  }

  private filePath(index: number): string {
    if (!this.multiFile) {
      return this.writePath;
    }
    return resolveInside(this.writePath, (this.layout.files[index] as LayoutFile).path);
  }

  /** Returns an open handle for file `index`, evicting the least recently used if at the limit. */
  private async handleFor(index: number): Promise<fs.FileHandle> {
    const cached = this.handles.get(index);
    if (cached) {
      this.handles.delete(index);
      this.handles.set(index, cached);
      return cached;
    }
    while (this.handles.size >= this.maxOpenFiles) {
      const [oldest, handle] = this.handles.entries().next().value as [number, fs.FileHandle];
      this.handles.delete(oldest);
      await handle.close();
    }
    const filePath = this.filePath(index);
    let handle: fs.FileHandle;
    if (this.created.has(index)) {
      handle = await fs.open(filePath, 'r+');
    } else {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      handle = await fs.open(filePath, 'w');
      this.created.add(index);
    }
    this.handles.set(index, handle);
    return handle;
  }

  private async closeAll(): Promise<void> {
    const handles = [...this.handles.values()];
    this.handles.clear();
    const results = await Promise.allSettled(handles.map((h) => h.close()));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      throw failed.reason;
    }
  }
}

/** write() may write fewer bytes than asked; loop until all of `data` is on disk. */
async function writeFully(handle: fs.FileHandle, data: Buffer, position: number, pieceIndex: number): Promise<void> {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await handle.write(data, written, data.length - written, position + written);
    if (bytesWritten === 0) {
      throw new Error(`Failed to write piece ${pieceIndex}: wrote 0 bytes`);
    }
    written += bytesWritten;
  }
}
