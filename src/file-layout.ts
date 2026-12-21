import * as path from 'path';

/** The parts of a torrent file entry needed to lay files out on disk. */
export interface LayoutFile {
  /** Path components below the download root. */
  path: string[];
  length: number;
  /** Start of this file in the torrent's joined byte stream. */
  offset: number;
  /** BEP 47 padding files are never written to disk. */
  padding?: boolean;
}

/** A piece of a stream byte range that falls inside one file. */
export interface FileSegment {
  fileIndex: number;
  /** Offset within the file. */
  fileOffset: number;
  /** Offset within the requested range. */
  rangeOffset: number;
  length: number;
}

/**
 * Maps byte ranges of the joined stream onto files. Files must be contiguous
 * and in order (each `offset` equals the previous file's end).
 */
export class FileLayout {
  readonly totalLength: number;
  private readonly ends: number[];

  constructor(readonly files: readonly LayoutFile[]) {
    let expected = 0;
    this.ends = files.map((f, i) => {
      if (!Number.isSafeInteger(f.length) || f.length < 0 || f.offset !== expected) {
        throw new RangeError(`Invalid layout: file ${i} has offset ${f.offset} and length ${f.length}`);
      }
      expected += f.length;
      return expected;
    });
    this.totalLength = expected;
  }

  /**
   * Splits `[offset, offset + length)` into per-file segments, in order.
   * Zero-length files never produce a segment.
   */
  segments(offset: number, length: number): FileSegment[] {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
      throw new RangeError(`Invalid range: ${length} bytes at ${offset}`);
    }
    if (offset + length > this.totalLength) {
      throw new RangeError(`Range of ${length} bytes at ${offset} extends past the ${this.totalLength}-byte total`);
    }
    const result: FileSegment[] = [];
    if (length === 0) {
      return result;
    }
    // First file whose end is past `offset` (binary search; ends never decrease).
    let lo = 0;
    let hi = this.ends.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.ends[mid] as number) > offset) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    let pos = offset;
    const end = offset + length;
    for (let i = lo; pos < end; i += 1) {
      const file = this.files[i] as LayoutFile;
      const fileEnd = this.ends[i] as number;
      const take = Math.min(fileEnd, end) - pos;
      if (take > 0) {
        result.push({ fileIndex: i, fileOffset: pos - file.offset, rangeOffset: pos - offset, length: take });
        pos += take;
      }
    }
    return result;
  }
}

/**
 * How many verified bytes each file has. Built from the pieces we have when
 * first asked, then kept up to date one piece at a time with `addPiece`, so
 * that reading it never scans every piece. A piece that spans two files counts
 * for both, and only once it's verified.
 */
export class FileProgress {
  private readonly done: Float64Array;

  constructor(
    private readonly layout: FileLayout,
    private readonly pieceLength: number,
    has: (index: number) => boolean,
  ) {
    this.done = new Float64Array(layout.files.length);
    // Each file looks only at the pieces it overlaps: pieces + files steps in all.
    layout.files.forEach((file, i) => {
      if (file.length === 0) return;
      const end = file.offset + file.length;
      for (let piece = Math.floor(file.offset / pieceLength); piece * pieceLength < end; piece += 1) {
        if (has(piece)) {
          const start = piece * pieceLength;
          this.done[i] = (this.done[i] as number) + Math.min(end, start + pieceLength) - Math.max(file.offset, start);
        }
      }
    });
  }

  /** A piece has been verified. */
  addPiece(index: number): void {
    const start = index * this.pieceLength;
    const length = Math.min(this.pieceLength, this.layout.totalLength - start);
    for (const segment of this.layout.segments(start, length)) {
      this.done[segment.fileIndex] = (this.done[segment.fileIndex] as number) + segment.length;
    }
  }

  /** Verified bytes of file `index`. */
  doneBytes(index: number): number {
    return this.done[index] ?? 0;
  }
}

/**
 * Checks one path component from a `.torrent`. These come from an untrusted
 * file, so anything that could climb out of or redirect within the download
 * root is rejected rather than cleaned up.
 */
export function checkPathComponent(component: string, where: string, windows = process.platform === 'win32'): void {
  if (component === '' || component === '.' || component === '..') {
    throw new Error(`Unsafe file path ${where}: component ${JSON.stringify(component)} is not allowed`);
  }
  if (/[\\/]/.test(component)) {
    throw new Error(`Unsafe file path ${where}: component ${JSON.stringify(component)} contains a path separator`);
  }
  if (/[\u0000-\u001f\u007f]/.test(component)) {
    throw new Error(`Unsafe file path ${where}: component ${JSON.stringify(component)} contains control characters`);
  }
  if (windows) {
    // ':' opens an NTFS alternate data stream, device names open devices, and
    // Windows drops trailing dots and spaces (so `a.` would be the same file as `a`).
    if (/[:<>"|?*]/.test(component) || /[. ]$/.test(component) || WINDOWS_RESERVED.test(component)) {
      throw new Error(`Unsafe file path ${where}: component ${JSON.stringify(component)} is not a valid Windows file name`);
    }
  }
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

export interface ValidatePathsOptions {
  /** Also apply Windows file-name rules. Default: `true` on Windows. */
  windows?: boolean;
  /**
   * Treat paths that differ only in case or Unicode normalization as the
   * same file. Default: `true` on macOS and Windows, whose usual file
   * systems behave that way.
   */
  caseInsensitive?: boolean;
}

/**
 * Rejects unsafe or conflicting file paths: bad components, duplicates, and a
 * path that is both a file and the parent directory of another file.
 * Padding files are skipped, since they are never written.
 */
export function validateFilePaths(files: readonly LayoutFile[], options: ValidatePathsOptions = {}): void {
  const windows = options.windows ?? process.platform === 'win32';
  const caseInsensitive = options.caseInsensitive ?? (windows || process.platform === 'darwin');
  const key = (components: string[]): string => {
    const joined = components.join('/').normalize('NFC');
    return caseInsensitive ? joined.toLowerCase() : joined;
  };
  const fileKeys = new Map<string, string>();
  const dirKeys = new Map<string, string>();
  files.forEach((file, i) => {
    if (file.padding) {
      return;
    }
    const display = JSON.stringify(file.path.join('/'));
    if (file.path.length === 0) {
      throw new Error(`Unsafe file path for file ${i}: path is empty`);
    }
    file.path.forEach((c) => checkPathComponent(c, display, windows));
    const k = key(file.path);
    const clash = fileKeys.get(k);
    if (clash !== undefined) {
      throw new Error(`Conflicting file paths: ${display} and ${clash} are the same file`);
    }
    fileKeys.set(k, display);
    for (let n = 1; n < file.path.length; n += 1) {
      const dk = key(file.path.slice(0, n));
      if (!dirKeys.has(dk)) {
        dirKeys.set(dk, display);
      }
    }
  });
  for (const [k, display] of fileKeys) {
    const child = dirKeys.get(k);
    if (child !== undefined) {
      throw new Error(`Conflicting file paths: ${display} is a file but ${child} uses it as a directory`);
    }
  }
}

/** Joins `components` under `root`, throwing if the result would leave `root`. */
export function resolveInside(root: string, components: string[]): string {
  const resolvedRoot = path.resolve(root);
  const full = path.resolve(resolvedRoot, ...components);
  if (!full.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Unsafe file path ${JSON.stringify(components.join('/'))}: resolves outside ${resolvedRoot}`);
  }
  return full;
}
