import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { downloadsFolder } from '../src/paths';

it("finds the user's Downloads folder, whatever Linux calls it", async () => {
  const homedir = await fs.mkdtemp(path.join(os.tmpdir(), 'bt-paths-'));
  try {
    const find = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) => downloadsFolder({ env, platform, homedir });
    expect(await find('darwin')).toBeUndefined();
    await fs.mkdir(path.join(homedir, 'Downloads'));
    await fs.mkdir(path.join(homedir, 'Téléchargements'));
    await fs.mkdir(path.join(homedir, '.config'));
    const dirs = path.join(homedir, '.config', 'user-dirs.dirs');
    await fs.writeFile(dirs, '# comment\nXDG_DOWNLOAD_DIR="$HOME/Téléchargements"\n');
    expect(await find('linux')).toBe(path.join(homedir, 'Téléchargements'));
    expect(await find('darwin')).toBe(path.join(homedir, 'Downloads'));
    expect(await find('linux', { XDG_DOWNLOAD_DIR: path.join(homedir, 'gone') })).toBe(path.join(homedir, 'Downloads'));
    await fs.writeFile(dirs, 'XDG_DOWNLOAD_DIR="$HOME/"\n'); // not used
    expect(await find('linux')).toBe(path.join(homedir, 'Downloads'));
  } finally {
    await fs.rm(homedir, { recursive: true, force: true });
  }
});
