import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { PART_SUFFIX, PieceWriter } from '../src/piece-writer';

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
});
