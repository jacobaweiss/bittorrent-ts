import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { LayoutFile } from '../src/file-layout';
import { PART_MARKER, PART_SUFFIX, PieceWriter } from '../src/piece-writer';

const HASH = Buffer.alloc(20, 0xab);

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
    const writer = await PieceWriter.open(outputPath, { infoHash: HASH, totalLength: payload.length, pieceLength });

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
    const writer = await PieceWriter.open(outputPath, { infoHash: HASH, totalLength: 3, pieceLength: 3 });
    await writer.writePiece(0, Buffer.from('abc'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('abc');
  });

  it('writes directly to the output path when usePartFile is false', async () => {
    const outputPath = path.join(dir, 'direct.bin');
    const writer = await PieceWriter.open(outputPath, { infoHash: HASH, totalLength: 2, pieceLength: 2, usePartFile: false });
    expect(writer.writePath).toBe(outputPath);
    await writer.writePiece(0, Buffer.from('hi'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('hi');
  });

  it('overwrites an existing output file of a different size', async () => {
    const outputPath = path.join(dir, 'existing.bin');
    await fs.writeFile(outputPath, Buffer.alloc(100, 1));
    const writer = await PieceWriter.open(outputPath, { infoHash: HASH, totalLength: 4, pieceLength: 4 });
    await writer.writePiece(0, Buffer.from('new!'));
    await writer.finish();
    expect(await fs.readFile(outputPath, 'utf8')).toBe('new!');
  });

  it('rejects writes past the end of the file or with bad indices', async () => {
    const writer = await PieceWriter.open(path.join(dir, 'x.bin'), { infoHash: HASH, totalLength: 10, pieceLength: 4 });
    await expect(writer.writePiece(2, Buffer.alloc(4))).rejects.toThrow(/past the end/);
    await expect(writer.writePiece(-1, Buffer.alloc(1))).rejects.toThrow(RangeError);
    await writer.writePiece(2, Buffer.alloc(2)); // the real 2-byte final piece
    await writer.abort();
  });

  it('abort closes the handle, deletes the partial file, and is idempotent', async () => {
    const outputPath = path.join(dir, 'aborted.bin');
    const writer = await PieceWriter.open(outputPath, { infoHash: HASH, totalLength: 4, pieceLength: 4 });
    await writer.writePiece(0, Buffer.from('half'));
    await writer.abort();
    await writer.abort();
    expect(await exists(outputPath + PART_SUFFIX)).toBe(false);
    expect(await exists(outputPath)).toBe(false);
    await expect(writer.writePiece(0, Buffer.from('more'))).rejects.toThrow(/closed/);
    await expect(writer.finish()).rejects.toThrow(/closed/);
  });

  it('validates its options', async () => {
    await expect(PieceWriter.open(path.join(dir, 'y'), { infoHash: HASH, totalLength: -1, pieceLength: 4 })).rejects.toThrow(
      /totalLength/,
    );
    await expect(PieceWriter.open(path.join(dir, 'y'), { infoHash: HASH, totalLength: 1, pieceLength: 0 })).rejects.toThrow(
      /pieceLength/,
    );
  });

  describe('resuming a single file', () => {
    const open = (keepPartial: boolean, infoHash = HASH) =>
      PieceWriter.open(path.join(dir, 'r.bin'), { infoHash, totalLength: 8, pieceLength: 4, keepPartial });
    const part = () => path.join(dir, 'r.bin' + PART_SUFFIX);

    it('keeps the partial file and its owner, continues it, and cleans up at the end', async () => {
      const first = await open(true);
      await first.writePiece(1, Buffer.from('5678'));
      await first.abort();
      expect((await fs.readdir(dir)).sort()).toEqual(['r.bin.part', 'r.bin.part' + PART_MARKER]);
      const second = await open(true);
      expect(second.resumed).toBe(true);
      expect((await second.readPiece(1, 0, 4))?.toString()).toBe('5678');
      await second.writePiece(0, Buffer.from('1234'));
      await second.finish();
      expect(await fs.readFile(path.join(dir, 'r.bin'), 'utf8')).toBe('12345678');
      expect(await fs.readdir(dir)).toEqual(['r.bin']);
    });

    it('leaves nothing behind when nothing was written, or without keepPartial', async () => {
      const empty = await open(true);
      await empty.abort();
      expect(empty.isPartialKept).toBe(false);
      const unwanted = await open(false);
      await unwanted.writePiece(0, Buffer.from('1234'));
      await unwanted.abort();
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it.each<[string, string | undefined, RegExp]>([
      ['of another torrent', 'cd'.repeat(20), /partial download of another torrent \(info hash cdcd/],
      ['with no owner', undefined, /was not created by this client/],
      ['with a damaged owner', 'xyz', /does not say which torrent/],
    ])('neither uses nor deletes a .part %s', async (_label, owner, error) => {
      await fs.writeFile(part(), 'someone');
      if (owner !== undefined) await fs.writeFile(part() + PART_MARKER, owner);
      for (const keep of [true, false]) await expect(open(keep)).rejects.toThrow(error);
      expect(await fs.readFile(part(), 'utf8')).toBe('someone');
    });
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
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 25, pieceLength: 8, files });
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
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 60, pieceLength: 4, files, maxOpenFiles: 2 });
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
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 12, pieceLength: 4, files });
      await writeAll(writer, payload, 4, [0, 1, 2]);
      await writer.finish();
      expect(await listTree(root)).toEqual(['a', 'b']);
      expect(await fs.readFile(path.join(root, 'b'), 'utf8')).toBe('defg');
    });

    it('abort removes the partial directory and leaves nothing behind', async () => {
      const files = layoutFiles([['x/a', 4], ['b', 4]]);
      const root = path.join(dir, 'aborted');
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 8, pieceLength: 4, files });
      await writer.writePiece(0, Buffer.from('half'));
      await writer.abort();
      await writer.abort();
      expect(await fs.readdir(dir)).toEqual([]);
      await expect(writer.writePiece(1, Buffer.from('more'))).rejects.toThrow(/closed/);
    });

    const oneFile = () => layoutFiles([['f', 2]]);

    it('reopens its own partial directory without truncating anything', async () => {
      const files = layoutFiles([['sub/a', 6], ['b', 2]]);
      const root = path.join(dir, 'again');
      const options = { infoHash: HASH, totalLength: 8, pieceLength: 4, files, keepPartial: true };
      const first = await PieceWriter.open(root, options);
      expect(first.resumed).toBe(false);
      await first.writePiece(0, Buffer.from('abcd'));
      await first.abort();
      expect(first.isPartialKept).toBe(true);

      const second = await PieceWriter.open(root, options);
      expect(second.resumed).toBe(true);
      expect((await second.readPiece(0, 0, 4))?.toString()).toBe('abcd');
      expect((await second.readPiece(0, 1, 2))?.toString()).toBe('bc');
      expect(await second.readPiece(1, 0, 4)).toBeUndefined(); // a is too short, b missing
      await second.writePiece(1, Buffer.from('efgh'));
      await second.finish();
      expect(await fs.readFile(path.join(root, 'sub', 'a'), 'utf8')).toBe('abcdef');
      expect(await listTree(root)).toEqual(['b', 'sub/a']);
      expect(await fs.readdir(dir)).toEqual(['again']);
    });

    it('refuses to resume through a symlink', async () => {
      const files = layoutFiles([['sub/a', 2]]);
      const root = path.join(dir, 'linked');
      const outside = path.join(dir, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'a'), 'mine');
      await fs.mkdir(root + PART_SUFFIX);
      await fs.writeFile(path.join(root + PART_SUFFIX, PART_MARKER), HASH.toString('hex'));
      const open = () => PieceWriter.open(root, { infoHash: HASH, totalLength: 2, pieceLength: 2, files });
      await fs.symlink(outside, path.join(root + PART_SUFFIX, 'sub'));
      await expect(open()).rejects.toThrow(/is a link/);
      await fs.rm(path.join(root + PART_SUFFIX, 'sub'));
      await fs.mkdir(path.join(root + PART_SUFFIX, 'sub'));
      await fs.symlink(path.join(outside, 'a'), path.join(root + PART_SUFFIX, 'sub', 'a'));
      await expect(open()).rejects.toThrow(/is not a file/);
      expect(await fs.readFile(path.join(outside, 'a'), 'utf8')).toBe('mine');
    });

    it('never deletes a .part directory it did not create', async () => {
      const root = path.join(dir, 'photos');
      await fs.mkdir(root + PART_SUFFIX);
      await fs.writeFile(path.join(root + PART_SUFFIX, 'precious.jpg'), 'user data');
      await expect(PieceWriter.open(root, { infoHash: HASH, totalLength: 2, pieceLength: 2, files: oneFile() })).rejects.toThrow(
        /was not created by this client/,
      );
      expect(await fs.readFile(path.join(root + PART_SUFFIX, 'precious.jpg'), 'utf8')).toBe('user data');
    });

    it('saves into an existing empty directory', async () => {
      const root = path.join(dir, 'empty-dir');
      await fs.mkdir(root);
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 2, pieceLength: 2, files: oneFile() });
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
      await expect(PieceWriter.open(root, { infoHash: HASH, totalLength: 2, pieceLength: 2, files: oneFile() })).rejects.toThrow(error);
      expect((await fs.readdir(dir)).sort()).toEqual(before);
    });

    it('keeps the verified files when something appears at the output path during the download', async () => {
      const root = path.join(dir, 'raced');
      const writer = await PieceWriter.open(root, { infoHash: HASH, totalLength: 2, pieceLength: 2, files: oneFile() });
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
        PieceWriter.open(path.join(dir, 'm'), { infoHash: HASH, totalLength: 1, pieceLength: 1, files: layoutFiles([[PART_MARKER, 1]]) }),
      ).rejects.toThrow(/reserves/);
    });

    it('rejects unsafe paths and mismatched lengths before touching the disk', async () => {
      const root = path.join(dir, 'unsafe');
      await expect(
        PieceWriter.open(root, { infoHash: HASH, totalLength: 1, pieceLength: 1, files: layoutFiles([['../escape', 1]]) }),
      ).rejects.toThrow(/Unsafe file path/);
      await expect(
        PieceWriter.open(root, { infoHash: HASH, totalLength: 5, pieceLength: 1, files: layoutFiles([['f', 1]]) }),
      ).rejects.toThrow(/add up to 1/);
      await expect(
        PieceWriter.open(root, { infoHash: HASH, totalLength: 1, pieceLength: 1, files: layoutFiles([['f', 1]]), usePartFile: false }),
      ).rejects.toThrow(/usePartFile/);
      expect(await fs.readdir(dir)).toEqual([]);
    });
  });
});
