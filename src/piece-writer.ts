import * as fs from 'fs/promises';
import * as path from 'path';

export interface PieceWriterOptions {
  totalLength: number;
  pieceLength: number;
  /**
   * Write to `<outputPath>.part` and rename to `outputPath` on `finish()`, so
   * an interrupted download is never mistaken for a complete file. Default `true`.
   */
  usePartFile?: boolean;
}

export const PART_SUFFIX = '.part';

/**
 * Writes verified pieces to their exact byte offsets in the output file (the
 * Node equivalent of Go's `file.WriteAt`). Pieces may arrive in any order.
 *
 * Call `finish()` once every piece is written, or `abort()` on failure.
 * Both close the file handle; `abort()` also deletes the partial file.
 */
export class PieceWriter {
  private closed = false;

  private constructor(
    private readonly handle: fs.FileHandle,
    readonly outputPath: string,
    /** The path being written: `outputPath`, or `outputPath + '.part'`. */
    readonly writePath: string,
    private readonly totalLength: number,
    private readonly pieceLength: number,
  ) {}

  static async open(outputPath: string, options: PieceWriterOptions): Promise<PieceWriter> {
    const { totalLength, pieceLength, usePartFile = true } = options;
    if (!Number.isInteger(totalLength) || totalLength < 0) {
      throw new RangeError(`Invalid totalLength: ${totalLength}`);
    }
    if (!Number.isInteger(pieceLength) || pieceLength <= 0) {
      throw new RangeError(`Invalid pieceLength: ${pieceLength}`);
    }
    const writePath = usePartFile ? outputPath + PART_SUFFIX : outputPath;
    await fs.mkdir(path.dirname(writePath), { recursive: true });
    // 'w' creates or truncates; positional writes may then land in any order.
    const handle = await fs.open(writePath, 'w');
    return new PieceWriter(handle, outputPath, writePath, totalLength, pieceLength);
  }

  /** Writes `data` for piece `index` at offset `index * pieceLength`. */
  async writePiece(index: number, data: Buffer): Promise<void> {
    if (this.closed) {
      throw new Error('PieceWriter is closed');
    }
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError(`Invalid piece index: ${index}`);
    }
    const offset = index * this.pieceLength;
    if (offset + data.length > this.totalLength) {
      throw new RangeError(
        `Piece ${index} (${data.length} bytes at offset ${offset}) extends past the end of the ${this.totalLength}-byte file`,
      );
    }
    let written = 0;
    // write() may write fewer bytes than asked; loop until the whole piece is on disk.
    while (written < data.length) {
      const { bytesWritten } = await this.handle.write(
        data,
        written,
        data.length - written,
        offset + written,
      );
      if (bytesWritten === 0) {
        throw new Error(`Failed to write piece ${index}: wrote 0 bytes`);
      }
      written += bytesWritten;
    }
  }

  /**
   * Sets the final file size, flushes, closes, and renames the `.part` file
   * into place. Call only after every piece has been written.
   */
  async finish(): Promise<void> {
    if (this.closed) {
      throw new Error('PieceWriter is closed');
    }
    this.closed = true;
    try {
      await this.handle.truncate(this.totalLength);
      await this.handle.sync();
    } finally {
      await this.handle.close();
    }
    if (this.writePath !== this.outputPath) {
      await fs.rename(this.writePath, this.outputPath);
    }
  }

  /** Closes the file and deletes the incomplete output. Safe to call more than once. */
  async abort(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.handle.close();
    } finally {
      await fs.rm(this.writePath, { force: true });
    }
  }
}
