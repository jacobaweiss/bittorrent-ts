import * as fs from 'fs/promises';
import * as path from 'path';
import { FileLayout, LayoutFile, resolveInside, validateFilePaths } from './file-layout';
import { errorMessage, FailureError } from './errors';

export interface PieceWriterOptions {
  /** Stored with the partial output, so that only the same torrent ever resumes it. */
  infoHash: Buffer;
  totalLength: number;
  pieceLength: number;
  /**
   * Write to `<outputPath>.part` and rename to `outputPath` on `finish()`, so
   * an interrupted download is never mistaken for a complete one. Default `true`.
   * Must be `true` for multi-file output.
   */
  usePartFile?: boolean;
  /**
   * Keep the partial output on `abort()` if it holds anything, so that a later
   * `open()` for the same torrent continues it. Default `false`: delete it.
   */
  keepPartial?: boolean;
  /**
   * Multi-file output: `outputPath` is the root directory and each file is
   * written at `<root>/<path...>`. Omit for a single file at `outputPath`.
   */
  files?: LayoutFile[];
  /** Most file handles kept open at once (multi-file). Default 64. */
  maxOpenFiles?: number;
  /**
   * `outputPath` holds this torrent's finished download from an earlier run
   * (Story 44): read the files where they are, opening them read-only until a
   * piece has to be written again, and never delete anything. `resumed` is
   * set, so the caller checks what's there.
   */
  inPlace?: boolean;
}

export const PART_SUFFIX = '.part';
export const DEFAULT_MAX_OPEN_FILES = 64;
/**
 * Names the file that says which torrent a partial download belongs to (its
 * info hash in hex). Inside a multi-file `.part` directory it has this name;
 * for a single file it's beside it, at `<output>.part` + this. Without it, a
 * `.part` isn't ours: it's neither resumed nor deleted.
 */
export const PART_MARKER = '.bittorrent-ts-partial';

/** Checks that an existing `.part` is this torrent's, and throws if not. */
async function checkOwnPart(writePath: string, markerPath: string, infoHash: Buffer): Promise<void> {
  const advice = 'remove it or choose another --out';
  const marker = (await lstatOrUndefined(markerPath))?.isFile() ? await fs.readFile(markerPath, 'utf8') : undefined;
  if (marker === undefined) {
    throw new FailureError('name-taken', `"${writePath}" already exists and was not created by this client; ${advice}`);
  }
  const owner = marker.trim();
  if (!/^[0-9a-f]{40}$/.test(owner)) {
    throw new FailureError('name-taken', `"${writePath}" already exists, but does not say which torrent it is from; ${advice}`);
  }
  if (owner !== infoHash.toString('hex')) {
    throw new FailureError('name-taken', `"${writePath}" is a partial download of another torrent (info hash ${owner}); ${advice}`);
  }
}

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
    throw new FailureError('name-taken', `Output path "${outputPath}" already exists and is not a directory`);
  }
  if ((await fs.readdir(outputPath)).length > 0) {
    throw new FailureError('name-taken', `Output directory "${outputPath}" already exists and is not empty`);
  }
}

/**
 * Writes verified pieces to their exact byte offsets on disk (the Node
 * equivalent of Go's `file.WriteAt`). Pieces may arrive in any order. A piece
 * that spans file boundaries is split and written to every file it touches.
 *
 * Single-file output goes to `<outputPath>.part`; multi-file output goes into
 * a `<outputPath>.part/` directory. If that exists and belongs to the same
 * torrent, it's opened as it is (`resumed`), and the caller should check what
 * it holds with `readPiece()`.
 *
 * Call `finish()` once every piece is written, or `abort()` on failure. Both
 * close every file handle; `abort()` also deletes the partial output, unless
 * `keepPartial` is set. After `finish()`, `readPiece()` reads the finished
 * files, and `abort()` only closes them. Calls are serialized internally.
 */
export class PieceWriter {
  private closed = false;
  /** The output is complete and in place: it can only be read. */
  private finished = false;
  private hasData = false;
  private partialKept = false;
  /** Open handles in least-recently-used order (Map keeps insertion order). */
  private readonly handles = new Map<number, fs.FileHandle>();
  /** Files created (truncated) so far; reopened later with 'r+', never 'w'. */
  private readonly created = new Set<number>();
  private chain: Promise<unknown> = Promise.resolve();
  /** In place: a piece has been written, so files are opened for writing from now on. */
  private writing = false;

  private constructor(
    readonly outputPath: string,
    /** The path being written: `outputPath`, or `outputPath + '.part'` (a directory for multi-file). */
    readonly writePath: string,
    private readonly layout: FileLayout,
    private readonly pieceLength: number,
    private readonly multiFile: boolean,
    private readonly maxOpenFiles: number,
    private readonly keepPartial: boolean,
    /** Where the info hash is stored, if writing to a `.part`. */
    private readonly markerPath: string | undefined,
    /** An earlier run's partial output was opened. It may hold anything, so check it. */
    readonly resumed: boolean,
    /** The finished output, opened where it is: see `PieceWriterOptions.inPlace`. */
    private readonly inPlace = false,
  ) {
    this.hasData = resumed;
  }

  /** After `abort()`: whether there is partial output left to resume. */
  get isPartialKept(): boolean {
    return this.partialKept;
  }

  static async open(outputPath: string, options: PieceWriterOptions): Promise<PieceWriter> {
    const { totalLength, pieceLength, usePartFile = true, files, maxOpenFiles = DEFAULT_MAX_OPEN_FILES } = options;
    const { infoHash, keepPartial = false } = options;
    if (!Number.isInteger(totalLength) || totalLength < 0) {
      throw new RangeError(`Invalid totalLength: ${totalLength}`);
    }
    if (!Number.isInteger(pieceLength) || pieceLength <= 0) {
      throw new RangeError(`Invalid pieceLength: ${pieceLength}`);
    }
    if (!Number.isInteger(maxOpenFiles) || maxOpenFiles < 1) {
      throw new RangeError(`Invalid maxOpenFiles: ${maxOpenFiles}`);
    }
    if (options.inPlace) {
      return PieceWriter.openInPlace(outputPath, totalLength, pieceLength, files, maxOpenFiles);
    }
    const writePath = usePartFile ? outputPath + PART_SUFFIX : outputPath;

    if (files === undefined) {
      const layout = new FileLayout([{ path: [], length: totalLength, offset: 0 }]);
      const markerPath = usePartFile ? writePath + PART_MARKER : undefined;
      const leftover = markerPath === undefined ? undefined : await lstatOrUndefined(writePath);
      if (markerPath !== undefined && leftover !== undefined) {
        await checkOwnPart(writePath, markerPath, infoHash);
        if (!leftover.isFile()) {
          throw new FailureError('name-taken', `"${writePath}" already exists and is not a file; remove it or choose another --out`);
        }
      }
      const resumed = leftover !== undefined;
      const writer = new PieceWriter(
        outputPath, writePath, layout, pieceLength, false, 1, keepPartial && usePartFile, markerPath, resumed,
      );
      await fs.mkdir(path.dirname(writePath), { recursive: true });
      if (markerPath !== undefined && !resumed) {
        // Before the data: a crash must never leave a `.part` that we don't recognize.
        await fs.writeFile(markerPath, infoHash.toString('hex'));
      }
      // 'w' creates or truncates; positional writes may then land in any order.
      writer.handles.set(0, await fs.open(writePath, resumed ? 'r+' : 'w'));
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
    const markerPath = path.join(writePath, PART_MARKER);
    const resumed = (await lstatOrUndefined(writePath)) !== undefined;
    if (resumed) {
      await checkOwnPart(writePath, markerPath, infoHash);
    } else {
      await fs.mkdir(path.dirname(writePath), { recursive: true });
      await fs.mkdir(writePath);
      await fs.writeFile(markerPath, infoHash.toString('hex'));
    }
    const writer = new PieceWriter(
      outputPath, writePath, layout, pieceLength, true, maxOpenFiles, keepPartial, markerPath, resumed,
    );
    if (resumed) {
      await writer.findExistingFiles();
    }
    return writer;
  }

  private static async openInPlace(
    outputPath: string,
    totalLength: number,
    pieceLength: number,
    files: LayoutFile[] | undefined,
    maxOpenFiles: number,
  ): Promise<PieceWriter> {
    if (files === undefined) {
      const layout = new FileLayout([{ path: [], length: totalLength, offset: 0 }]);
      const writer = new PieceWriter(outputPath, outputPath, layout, pieceLength, false, 1, true, undefined, true, true);
      const stat = await lstatOrUndefined(outputPath);
      if (stat !== undefined && !stat.isFile()) {
        throw new Error(`"${outputPath}" is not a file`);
      }
      if (stat !== undefined) writer.created.add(0);
      return writer;
    }
    const layout = new FileLayout(files);
    if (layout.totalLength !== totalLength) {
      throw new RangeError(`File lengths add up to ${layout.totalLength}, but totalLength is ${totalLength}`);
    }
    validateFilePaths(files);
    const stat = await lstatOrUndefined(outputPath);
    if (!stat?.isDirectory()) {
      throw new Error(`"${outputPath}" is not a directory`);
    }
    const writer = new PieceWriter(outputPath, outputPath, layout, pieceLength, true, maxOpenFiles, true, undefined, true, true);
    await writer.findExistingFiles();
    return writer;
  }

  /** Marks the files an earlier run created, so they're opened without truncating them. */
  private async findExistingFiles(): Promise<void> {
    const realRoot = await fs.realpath(this.writePath);
    const checkedDirs = new Set<string>();
    for (const [i, file] of this.layout.files.entries()) {
      if (file.padding) {
        continue;
      }
      // Never write through a link that leads out of the partial directory.
      const dir = path.dirname(this.filePath(i));
      if (!checkedDirs.has(dir)) {
        checkedDirs.add(dir);
        const realDir = await fs.realpath(dir).catch(() => undefined);
        if (realDir !== undefined && realDir !== path.join(realRoot, ...file.path.slice(0, -1))) {
          throw new Error(`"${dir}" is a link; remove "${this.writePath}" or choose another --out`);
        }
      }
      const stat = await lstatOrUndefined(this.filePath(i));
      if (stat === undefined) {
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`"${this.filePath(i)}" is not a file; remove "${this.writePath}" or choose another --out`);
      }
      this.created.add(i);
    }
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
      if (this.inPlace && !this.writing) {
        // Reopen what was opened read-only. Only now, so that untouched files stay read-only.
        this.writing = true;
        await this.closeAll();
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
      this.hasData = true;
    });
  }

  /**
   * Reads `length` bytes from `begin` within piece `index`. Resolves with
   * `undefined` if the files don't reach that far. The bytes are unchecked.
   */
  readPiece(index: number, begin: number, length: number): Promise<Buffer | undefined> {
    return this.serialize(async () => {
      if (!this.finished) {
        this.assertOpen();
      }
      const data = Buffer.alloc(length);
      for (const seg of this.layout.segments(index * this.pieceLength + begin, length)) {
        if (this.layout.files[seg.fileIndex]?.padding) {
          continue; // all zeros
        }
        if (!this.created.has(seg.fileIndex)) {
          return undefined;
        }
        const handle = await this.handleFor(seg.fileIndex);
        let done = 0;
        while (done < seg.length) {
          const { bytesRead } = await handle.read(data, seg.rangeOffset + done, seg.length - done, seg.fileOffset + done);
          if (bytesRead === 0) {
            return undefined;
          }
          done += bytesRead;
        }
      }
      return data;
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
      if (this.inPlace) {
        await this.finishInPlace();
        return;
      }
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
        // Clean up as on any other failure. (Not abort(), which waits for this call.)
        this.closed = true;
        await this.keepOrDiscard();
        throw err;
      }
      this.closed = true;
      await this.closeAll();
      if (this.writePath === this.outputPath) {
        this.finished = true;
        return;
      }
      try {
        if (this.multiFile) {
          await checkOutputDirectoryFree(this.outputPath);
        }
        // rename() replaces an empty directory, so an empty output directory needs no special case.
        await fs.rename(this.writePath, this.outputPath);
      } catch (err) {
        const reason = errorMessage(err);
        throw new Error(`Download complete, but it could not be moved to "${this.outputPath}" (${reason}); the files are in "${this.writePath}"`, { cause: err });
      }
      await fs.rm(this.multiFile ? path.join(this.outputPath, PART_MARKER) : (this.markerPath as string), { force: true });
      this.finished = true;
    });
  }

  /**
   * In place, files are only touched if they must be: one that's missing
   * (empty, since every piece is verified) is created, and one of the wrong
   * size is cut to size. The rest stay as they are, read-only.
   */
  private async finishInPlace(): Promise<void> {
    try {
      for (const [i, file] of this.layout.files.entries()) {
        if (file.padding) continue;
        const stat = this.created.has(i) ? await lstatOrUndefined(this.filePath(i)) : undefined;
        if (stat?.size === file.length) continue;
        if (!this.writing) {
          this.writing = true;
          await this.closeAll();
        }
        const handle = await this.handleFor(i);
        await handle.truncate(file.length);
        await handle.sync();
      }
      for (const handle of this.writing ? this.handles.values() : []) {
        await handle.sync();
      }
    } finally {
      this.closed = true;
      await this.closeAll();
    }
    this.finished = true;
  }

  /** Closes every file, and deletes the incomplete output unless it's to be kept. Safe to call more than once. */
  async abort(): Promise<void> {
    if (this.finished) {
      this.finished = false;
      await this.chain.catch(() => undefined);
      await this.closeAll();
      return;
    }
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.chain.catch(() => undefined); // let an in-progress write release its handle
    if (this.inPlace) {
      await this.closeAll(); // finished files: never deleted
      return;
    }
    await this.keepOrDiscard();
  }

  /** Closes every handle. Then deletes the partial output, unless it's wanted and holds something. */
  private async keepOrDiscard(): Promise<void> {
    this.partialKept = this.keepPartial && this.hasData;
    try {
      await this.closeAll();
    } finally {
      if (!this.partialKept) {
        await fs.rm(this.writePath, { recursive: true, force: true });
        if (this.markerPath !== undefined) {
          await fs.rm(this.markerPath, { force: true });
        }
      }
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
    const root = this.finished ? this.outputPath : this.writePath;
    if (!this.multiFile) {
      return root;
    }
    return resolveInside(root, (this.layout.files[index] as LayoutFile).path);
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
      handle = await fs.open(filePath, this.finished || (this.inPlace && !this.writing) ? 'r' : 'r+');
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
