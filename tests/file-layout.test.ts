import * as path from 'path';
import { FileLayout, FileProgress, LayoutFile, resolveInside, validateFilePaths } from '../src/file-layout';

/** Builds contiguous layout files from `[path, length]` pairs. */
function layoutFiles(entries: Array<[string, number, boolean?]>): LayoutFile[] {
  let offset = 0;
  return entries.map(([p, length, padding]) => {
    const file = { path: p.split('/'), length, offset, padding: padding ?? false };
    offset += length;
    return file;
  });
}

describe('FileLayout', () => {
  // a: [0,10)  empty: [10,10)  b: [10,13)  c: [13,30)
  const layout = new FileLayout(layoutFiles([['a', 10], ['empty', 0], ['b', 3], ['c', 17]]));

  it('sums file lengths', () => {
    expect(layout.totalLength).toBe(30);
  });

  it('maps a range inside one file', () => {
    expect(layout.segments(2, 5)).toEqual([{ fileIndex: 0, fileOffset: 2, rangeOffset: 0, length: 5 }]);
    expect(layout.segments(20, 10)).toEqual([{ fileIndex: 3, fileOffset: 7, rangeOffset: 0, length: 10 }]);
  });

  it('splits a range across several files, skipping zero-length ones', () => {
    expect(layout.segments(8, 10)).toEqual([
      { fileIndex: 0, fileOffset: 8, rangeOffset: 0, length: 2 },
      { fileIndex: 2, fileOffset: 0, rangeOffset: 2, length: 3 },
      { fileIndex: 3, fileOffset: 0, rangeOffset: 5, length: 5 },
    ]);
  });

  it('starts at the right file when the range begins exactly at a boundary', () => {
    expect(layout.segments(10, 3)).toEqual([{ fileIndex: 2, fileOffset: 0, rangeOffset: 0, length: 3 }]);
    expect(layout.segments(13, 1)).toEqual([{ fileIndex: 3, fileOffset: 0, rangeOffset: 0, length: 1 }]);
  });

  it('covers the whole stream', () => {
    const segs = layout.segments(0, 30);
    expect(segs.map((s) => [s.fileIndex, s.length])).toEqual([
      [0, 10],
      [2, 3],
      [3, 17],
    ]);
  });

  it('handles leading and trailing zero-length files', () => {
    const l = new FileLayout(layoutFiles([['z1', 0], ['x', 4], ['z2', 0]]));
    expect(l.segments(0, 4)).toEqual([{ fileIndex: 1, fileOffset: 0, rangeOffset: 0, length: 4 }]);
    expect(l.segments(4, 0)).toEqual([]);
  });

  it('rejects ranges past the end and non-contiguous files', () => {
    expect(() => layout.segments(25, 6)).toThrow(RangeError);
    expect(() => layout.segments(-1, 1)).toThrow(RangeError);
    expect(
      () =>
        new FileLayout([
          { path: ['a'], length: 5, offset: 0 },
          { path: ['b'], length: 5, offset: 6 },
        ]),
    ).toThrow(/offset 6/);
  });

  it('finds segments in a layout with many files', () => {
    const many = new FileLayout(layoutFiles(Array.from({ length: 10_000 }, (_, i): [string, number] => [`f${i}`, 3])));
    // f9998 is [29994, 29997), f9999 is [29997, 30000).
    expect(many.segments(29_996, 4)).toEqual([
      { fileIndex: 9998, fileOffset: 2, rangeOffset: 0, length: 1 },
      { fileIndex: 9999, fileOffset: 0, rangeOffset: 1, length: 3 },
    ]);
  });
});

describe('validateFilePaths', () => {
  const check = (paths: string[][], caseInsensitive = false) =>
    validateFilePaths(
      paths.map((p, i) => ({ path: p, length: 1, offset: i })),
      { caseInsensitive },
    );

  it('accepts ordinary nested paths', () => {
    expect(() => check([['a.txt'], ['sub', 'b.txt'], ['sub', 'deeper', 'c'], ['a..b']])).not.toThrow();
  });

  it.each<[string, string[]]>([
    ['..', ['..', 'etc', 'passwd']],
    ['.. in the middle', ['sub', '..', '..', 'x']],
    ['.', ['.', 'x']],
    ['an empty component', ['sub', '', 'x']],
    ['an absolute path', ['/etc', 'passwd']],
    ['an embedded slash', ['sub/../../x']],
    ['an embedded backslash', ['..\\..\\evil.exe']],
    ['a control character', ['bad\nname']],
    ['an empty path', []],
  ])('rejects %s', (_label, p) => {
    expect(() => check([p])).toThrow(/Unsafe file path/);
  });

  it('rejects duplicate paths', () => {
    expect(() => check([['a', 'b'], ['a', 'b']])).toThrow(/same file/);
  });

  it('rejects a path used both as a file and as a directory', () => {
    expect(() => check([['a'], ['a', 'b']])).toThrow(/uses it as a directory/);
    expect(() => check([['x', 'y', 'z'], ['x', 'y']])).toThrow(/uses it as a directory/);
  });

  it('compares case and Unicode normalization only when case-insensitive', () => {
    expect(() => check([['README'], ['readme']])).not.toThrow();
    expect(() => check([['README'], ['readme']], true)).toThrow(/same file/);
    expect(() => check([['Dir'], ['dir', 'f']], true)).toThrow(/uses it as a directory/);
    // "é" precomposed (NFC) vs "e" + combining accent (NFD)
    expect(() => check([['caf\u00e9'], ['cafe\u0301']], true)).toThrow(/same file/);
  });

  it.each([['a.'], ['a '], ['file.txt:stream'], ['CON'], ['nul.txt'], ['com1'], ['what?']])(
    'rejects %j under Windows rules only',
    (name) => {
      const files = [{ path: ['dir', name], length: 1, offset: 0 }];
      expect(() => validateFilePaths(files, { windows: false, caseInsensitive: false })).not.toThrow();
      expect(() => validateFilePaths(files, { windows: true })).toThrow(/not a valid Windows file name/);
    },
  );

  it('accepts ordinary names under Windows rules', () => {
    const files = [{ path: ['console.log', 'con-tent', 'a.b'], length: 1, offset: 0 }];
    expect(() => validateFilePaths(files, { windows: true })).not.toThrow();
  });

  it('ignores padding files, which are never written', () => {
    const files = [
      { path: ['a'], length: 1, offset: 0 },
      { path: ['..', 'pad'], length: 1, offset: 1, padding: true },
      { path: ['a', 'pad'], length: 1, offset: 2, padding: true },
    ];
    expect(() => validateFilePaths(files, { caseInsensitive: false })).not.toThrow();
  });
});

describe('resolveInside', () => {
  it('joins paths under the root and refuses to leave it', () => {
    expect(resolveInside('/r', ['a', 'b'])).toBe(path.resolve('/r/a/b'));
    expect(() => resolveInside('/r', ['..', 'x'])).toThrow(/outside/);
    expect(() => resolveInside('/r', ['/etc'])).toThrow(/outside/);
    expect(() => resolveInside('/r', [])).toThrow(/outside/);
  });
});

describe('FileProgress', () => {
  // Pieces of 8 bytes over files of 10, 0 and 10: piece 1 is shared by a.bin and b.bin.
  const layout = new FileLayout(layoutFiles([['a.bin', 10], ['empty', 0], ['b.bin', 10]]));
  const done = (progress: FileProgress): number[] => [0, 1, 2].map((i) => progress.doneBytes(i));

  it('counts a piece shared by two files toward both, only once it is verified', () => {
    const progress = new FileProgress(layout, 8, () => false);
    progress.addPiece(0);
    expect(done(progress)).toEqual([8, 0, 0]); // a.bin's last 2 bytes are in piece 1, not verified yet
    progress.addPiece(1);
    expect(done(progress)).toEqual([10, 0, 6]);
    progress.addPiece(2);
    expect(done(progress)).toEqual([10, 0, 10]);
  });

  it('starts from the pieces there already, the same as adding them one by one', () => {
    expect(done(new FileProgress(layout, 8, (i) => i === 1))).toEqual([2, 0, 6]);
    expect(done(new FileProgress(layout, 8, (i) => i !== 1))).toEqual([8, 0, 4]);
  });
});
