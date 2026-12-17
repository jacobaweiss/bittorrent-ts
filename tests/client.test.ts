import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { resolveOutputPath, safeFileName } from '../src/client';

describe('safeFileName', () => {
  it('keeps ordinary names', () => {
    expect(safeFileName('debian-13.0.0-amd64-netinst.iso')).toBe('debian-13.0.0-amd64-netinst.iso');
    expect(safeFileName('a..b')).toBe('a..b');
  });

  it('strips directories so a malicious name cannot escape the target directory', () => {
    expect(safeFileName('../../.bashrc')).toBe('.bashrc');
    expect(safeFileName('/etc/passwd')).toBe('passwd');
    expect(safeFileName('..\\..\\evil.exe')).toBe('evil.exe');
    expect(safeFileName('dir/file.iso/')).toBe('file.iso');
  });

  it('removes control characters', () => {
    expect(safeFileName('bad\nname\u0007.iso')).toBe('badname.iso');
  });

  it.each(['', '.', '..', '../..', '/', '\u0001'])('rejects %j', (name) => {
    expect(() => safeFileName(name)).toThrow(/not a usable file name/);
  });
});

describe('resolveOutputPath', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'client-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('defaults to <cwd>/<torrent name>', async () => {
    await expect(resolveOutputPath('file.iso', undefined, dir)).resolves.toBe(path.join(dir, 'file.iso'));
  });

  it('uses --out as the file path', async () => {
    await expect(resolveOutputPath('file.iso', 'custom.bin', dir)).resolves.toBe(path.join(dir, 'custom.bin'));
    await expect(resolveOutputPath('file.iso', '/abs/x.bin', dir)).resolves.toBe('/abs/x.bin');
  });

  it('places the file inside --out when it is an existing directory or ends with a separator', async () => {
    await fs.mkdir(path.join(dir, 'existing'));
    await expect(resolveOutputPath('file.iso', 'existing', dir)).resolves.toBe(
      path.join(dir, 'existing', 'file.iso'),
    );
    await expect(resolveOutputPath('file.iso', 'new-dir/', dir)).resolves.toBe(
      path.join(dir, 'new-dir', 'file.iso'),
    );
  });

  it('always saves a multi-file torrent in a <name> directory', async () => {
    const multiFile = { multiFile: true };
    await expect(resolveOutputPath('dataset', undefined, dir, multiFile)).resolves.toBe(path.join(dir, 'dataset'));
    await expect(resolveOutputPath('dataset', 'out', dir, multiFile)).resolves.toBe(path.join(dir, 'out', 'dataset'));
    await expect(resolveOutputPath('dataset', 'out/', dir, multiFile)).resolves.toBe(path.join(dir, 'out', 'dataset'));
    await expect(resolveOutputPath('../../dataset', '/abs', dir, multiFile)).resolves.toBe('/abs/dataset');
  });

  it('sanitizes the torrent name in every case', async () => {
    await expect(resolveOutputPath('../escape.iso', undefined, dir)).resolves.toBe(path.join(dir, 'escape.iso'));
  });
});
