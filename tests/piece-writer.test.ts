import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { LayoutFile } from '../src/file-layout';
import { PART_MARKER, PART_SUFFIX, PieceWriter } from '../src/piece-writer';

describe('PieceWriter', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'piece-writer-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false,
    );

  it('assembles pieces written out of order into the exact file', async () => {
    const pieceLength = 1000;
    const payload = crypto.randomBytes(4500); // 4 full pieces + 500-byte final piece
    const outputPath = path.join(dir, 'out.bin');
    const writer = await PieceWriter.open(outputPath, { totalLength: payload.length, pieceLength });

    for (const index of [3, 0, 4, 2, 1]) {
      const start = index * pieceLength;
      await writer.writePiece(index, payload.subarray(start, Math.min(payload.length, start + pieceLength)));
    }
    expect(await exists(outputPath)).toBe(false); // still the .part file
    await writer.finish();

    const written = await fs.readFile(outputPath);
    const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    expect(sha256(written)).toBe(sha256(payload));
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);
  });

  it('creates missing parent directories', async () => {
    const outputPath = path.join(dir, 'a', 'b', 'out.bin');
    const writer = await PieceWriter.open(outputPath, { totalLength: 3, pieceLength: 3 });
    await writer.writePiece(0, Buffer.from('abc'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('abc');
  });

  it('writes directly to the output path when usePartFile is false', async () => {
    const outputPath = path.join(dir, 'direct.bin');
    const writer = await PieceWriter.open(outputPath, { totalLength: 2, pieceLength: 2, usePartFile: false });
    expect(writer.writePath).toBe(outputPath);
    await writer.writePiece(0, Buffer.from('hi'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('hi');
  });

  it('overwrites an existing output file of a different size', async () => {
    const outputPath = path.join(dir, 'existing.bin');
    await fs.writeFile(outputPath + PART_SUFFIX, Buffer.alloc(100, 1));
    const writer = await PieceWriter.open(outputPath, { totalLength: 4, pieceLength: 4 });
    await writer.writePiece(0, Buffer.from('new!'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('new!');
  });

  it('rejects writes past the end of the file or with bad indices', async () => {
    const writer = await PieceWriter.open(path.join(dir, 'x.bin'), { totalLength: 10, pieceLength: 4 });
    await expect(writer.writePiece(2, Buffer.alloc(4))).rejects.toThrow(/past the end/);
    await expect(writer.writePiece(-1, Buffer.alloc(1))).rejects.toThrow(RangeError);
    await writer.writePiece(2, Buffer.alloc(2)); // the real 2-byte final piece
    await writer.abort();
  });

  it('abort closes the handle, deletes the partial file, and is idempotent', async () => {
    const outputPath = path.join(dir, 'aborted.bin');
    const writer = await PieceWriter.open(outputPath, { totalLength: 4, pieceLength: 4 });
    await writer.writePiece(0, Buffer.from('half'));
    await writer.abort();
    await writer.abort();
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);
    expect(await exists(outputPath)).toBe(false);
    await expect(writer.writePiece(0, Buffer.from('more'))).rejects.toThrow(/closed/);
    await expect(writer.finish()).rejects.toThrow(/closed/);
  });

  it('validates its options', async () => {
    await expect(PieceWriter.open(path.join(dir, 'y'), { totalLength: -1, pieceLength: 4 })).rejects.toThrow(
      /totalLength/,
    );
    await expect(PieceWriter.open(path.join(dir, 'y'), { totalLength: 1, pieceLength: 0 })).rejects.toThrow(
      /pieceLength/,
    );
  });

  describe('multi-file output', () => {
    function layoutFiles(entries: Array<[string, number, boolean?]>): LayoutFile[] {
      let offset = 0;
      return entries.map(([p, length, padding]) => {
        const file = { path: p.split('/'), length, offset, padding: padding ?? false };
        offset += length;
        return file;
      });
    }

    /** Writes `payload` as pieces of `pieceLength` in the given order. */
    async function writeAll(writer: PieceWriter, payload: Buffer, pieceLength: number, order: number[]) {
      for (const index of order) {
        const start = index * pieceLength;
        await writer.writePiece(index, payload.subarray(start, Math.min(payload.length, start + pieceLength)));
      }
    }

    async function listTree(root: string): Promise<string[]> {
      const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
      return entries
        .filter((e) => e.isFile())
        .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
        .sort();
    }

    it('splits pieces that span several files, including tiny and empty ones', async () => {
      // Piece length 8: piece 0 covers a (5) + start of b; piece 1 covers rest of b, tiny, empty, start of c.
      const files = layoutFiles([
        ['a.bin', 5],
        ['sub/b.bin', 6],
        ['sub/tiny', 1],
        ['sub/deeper/empty', 0],
        ['c.bin', 13],
      ]);
      const payload = crypto.randomBytes(25);
      const root = path.join(dir, 'root');
      const writer = await PieceWriter.open(root, { totalLength: 25, pieceLength: 8, files });
      expect(writer.writePath).toBe(root + PART_SUFFIX);

      await writeAll(writer, payload, 8, [3, 1, 0, 2]);
      expect(await exists(root)).toBe(false);
      await writer.finish();

      expect(await listTree(root)).toEqual(['a.bin', 'c.bin', 'sub/b.bin', 'sub/deeper/empty', 'sub/tiny']);
      for (const file of files) {
        const content = await fs.readFile(path.join(root, ...file.path));
        expect(content.equals(payload.subarray(file.offset, file.offset + file.length))).toBe(true);
      }
      expect(await exists(root + PART_SUFFIX)).toBe(false);
    });

    it('keeps few handles open and reopens files without truncating them', async () => {
      // 20 files of 3 bytes with 4-byte pieces: most pieces touch two files.
      const files = layoutFiles(Array.from({ length: 20 }, (_, i): [string, number] => [`d${i % 3}/f${i}`, 3]));
      const payload = crypto.randomBytes(60);
      const root = path.join(dir, 'many');
      const writer = await PieceWriter.open(root, { totalLength: 60, pieceLength: 4, files, maxOpenFiles: 2 });
      // Out of order, so files are evicted and reopened between their two halves.
      await writeAll(writer, payload, 4, [14, 0, 7, 3, 11, 1, 9, 5, 13, 2, 8, 4, 12, 6, 10]);
      expect(writer.openFileCount).toBeLessThanOrEqual(2);
      await writer.finish();
      expect(writer.openFileCount).toBe(0);
      for (const file of files) {
        const content = await fs.readFile(path.join(root, ...file.path));
        expect(content.equals(payload.subarray(file.offset, file.offset + 3))).toBe(true);
      }
    });

    it('never writes padding files', async () => {
      const files = layoutFiles([['a', 3], ['.pad/5', 5, true], ['b', 4]]);
      const payload = Buffer.concat([Buffer.from('abc'), Buffer.alloc(5), Buffer.from('defg')]);
      const root = path.join(dir, 'padded');
      const writer = await PieceWriter.open(root, { totalLength: 12, pieceLength: 4, files });
      await writeAll(writer, payload, 4, [0, 1, 2]);
      await writer.finish();
      expect(await listTree(root)).toEqual(['a', 'b']);
      expect(await fs.readFile(path.join(root, 'b'), 'utf8')).toBe('defg');
    });

    it('abort removes the partial directory and leaves nothing behind', async () => {
      const files = layoutFiles([['x/a', 4], ['b', 4]]);
      const root = path.join(dir, 'aborted');
      const writer = await PieceWriter.open(root, { totalLength: 8, pieceLength: 4, files });
      await writer.writePiece(0, Buffer.from('half'));
      await writer.abort();
      await writer.abort();
      expect(await fs.readdir(dir)).toEqual([]);
      await expect(writer.writePiece(1, Buffer.from('more'))).rejects.toThrow(/closed/);
    });

    const oneFile = () => layoutFiles([['f', 2]]);

    it('replaces a leftover partial directory from an earlier run', async () => {
      const root = path.join(dir, 'again');
      await fs.mkdir(path.join(root + PART_SUFFIX, 'stale'), { recursive: true });
      await fs.writeFile(path.join(root + PART_SUFFIX, PART_MARKER), '');
      await fs.writeFile(path.join(root + PART_SUFFIX, 'stale', 'junk'), 'old');
      const writer = await PieceWriter.open(root, { totalLength: 2, pieceLength: 2, files: oneFile() });
      await writer.writePiece(0, Buffer.from('ok'));
      await writer.finish();
      expect(await listTree(root)).toEqual(['f']); // no marker, no stale files
      expect(await fs.readdir(dir)).toEqual(['again']);
    });

    it('never deletes a .part directory it did not create', async () => {
      const root = path.join(dir, 'photos');
      await fs.mkdir(root + PART_SUFFIX);
      await fs.writeFile(path.join(root + PART_SUFFIX, 'precious.jpg'), 'user data');
      await expect(PieceWriter.open(root, { totalLength: 2, pieceLength: 2, files: oneFile() })).rejects.toThrow(
        /was not created by this client/,
      );
      expect(await fs.readFile(path.join(root + PART_SUFFIX, 'precious.jpg'), 'utf8')).toBe('user data');
    });

    it('saves into an existing empty directory', async () => {
      const root = path.join(dir, 'empty-dir');
      await fs.mkdir(root);
      const writer = await PieceWriter.open(root, { totalLength: 2, pieceLength: 2, files: oneFile() });
      await writer.writePiece(0, Buffer.from('ok'));
      await writer.finish();
      expect(await listTree(root)).toEqual(['f']);
    });

    it.each<[string, (root: string) => Promise<void>, RegExp]>([
      ['a file', (root) => fs.writeFile(root, 'a file'), /already exists and is not a directory/],
      ['a non-empty directory', async (root) => {
        await fs.mkdir(root);
        await fs.writeFile(path.join(root, 'keep.txt'), 'mine');
      }, /already exists and is not empty/],
      ['a symlink to a directory', async (root) => {
        await fs.mkdir(path.join(dir, 'elsewhere'));
        await fs.symlink(path.join(dir, 'elsewhere'), root);
      }, /already exists and is not a directory/],
      ['a dangling symlink', (root) => fs.symlink(path.join(dir, 'missing'), root), /already exists and is not a directory/],
    ])('refuses to start when the output path is %s', async (_label, setup, error) => {
      const root = path.join(dir, 'taken');
      await setup(root);
      const before = (await fs.readdir(dir)).sort();
      await expect(PieceWriter.open(root, { totalLength: 2, pieceLength: 2, files: oneFile() })).rejects.toThrow(error);
      expect((await fs.readdir(dir)).sort()).toEqual(before);
    });

    it('keeps the verified files when something appears at the output path during the download', async () => {
      const root = path.join(dir, 'raced');
      const writer = await PieceWriter.open(root, { totalLength: 2, pieceLength: 2, files: oneFile() });
      await writer.writePiece(0, Buffer.from('ok'));
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'intruder'), 'x');
      await expect(writer.finish()).rejects.toThrow(/Download complete, but it could not be moved.*files are in/);
      await writer.abort(); // what the downloader does next: must not delete the finished files
      expect(await fs.readFile(path.join(root + PART_SUFFIX, 'f'), 'utf8')).toBe('ok');
      expect(await listTree(root)).toEqual(['intruder']);
    });

    it('rejects a torrent that uses the reserved marker name', async () => {
      await expect(
        PieceWriter.open(path.join(dir, 'm'), { totalLength: 1, pieceLength: 1, files: layoutFiles([[PART_MARKER, 1]]) }),
      ).rejects.toThrow(/reserves/);
    });

    it('rejects unsafe paths and mismatched lengths before touching the disk', async () => {
      const root = path.join(dir, 'unsafe');
      await expect(
        PieceWriter.open(root, { totalLength: 1, pieceLength: 1, files: layoutFiles([['../escape', 1]]) }),
      ).rejects.toThrow(/Unsafe file path/);
      await expect(
        PieceWriter.open(root, { totalLength: 5, pieceLength: 1, files: layoutFiles([['f', 1]]) }),
      ).rejects.toThrow(/add up to 1/);
      await expect(
        PieceWriter.open(root, { totalLength: 1, pieceLength: 1, files: layoutFiles([['f', 1]]), usePartFile: false }),
      ).rejects.toThrow(/usePartFile/);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  });
});
