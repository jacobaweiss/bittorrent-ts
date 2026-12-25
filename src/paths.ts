import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/** Environment variable that chooses another state directory, like `--home`. */
export const HOME_ENV = 'BITTORRENT_TS_HOME';

export interface StateHomeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
}

/**
 * Where the library, the daemon's settings, its log and its socket live:
 * `BITTORRENT_TS_HOME` if set, otherwise the usual place for app state on
 * this system.
 */
export function defaultStateHome({ env = process.env, platform = process.platform, homedir = os.homedir() }: StateHomeOptions = {}): string {
  const chosen = env[HOME_ENV];
  if (chosen !== undefined && chosen !== '') {
    return path.resolve(chosen);
  }
  switch (platform) {
    case 'darwin':
      return path.join(homedir, 'Library', 'Application Support', 'bittorrent-ts');
    case 'win32':
      return path.join(env['LOCALAPPDATA'] || path.join(homedir, 'AppData', 'Local'), 'bittorrent-ts');
    default: {
      const state = env['XDG_STATE_HOME'];
      return path.join(state && path.isAbsolute(state) ? state : path.join(homedir, '.local', 'state'), 'bittorrent-ts');
    }
  }
}

/**
 * The user's Downloads folder, if it exists: where people look for what they
 * downloaded. On Linux it may have another name, in another language, which
 * `user-dirs.dirs` says.
 */
export async function downloadsFolder({ env = process.env, platform = process.platform, homedir = env['HOME'] || os.homedir() }: StateHomeOptions = {}): Promise<string | undefined> {
  const candidates = [path.join(homedir, 'Downloads')];
  if (platform !== 'darwin' && platform !== 'win32') {
    const config = env['XDG_CONFIG_HOME'] || path.join(homedir, '.config');
    const dirs = await fs.readFile(path.join(config, 'user-dirs.dirs'), 'utf8').catch(() => '');
    const chosen = env['XDG_DOWNLOAD_DIR'] ?? /^\s*XDG_DOWNLOAD_DIR="(.*)"/m.exec(dirs)?.[1];
    const dir = chosen?.replace(/^\$HOME(?=\/|$)/, homedir);
    // A folder that isn't used is set to the home directory itself.
    if (dir !== undefined && path.isAbsolute(dir) && path.resolve(dir) !== path.resolve(homedir)) candidates.unshift(dir);
  }
  for (const dir of candidates) {
    if (await fs.stat(dir).then((s) => s.isDirectory(), () => false)) return dir;
  }
  return undefined;
}

/**
 * A key under which two paths compare equal when they name the same place:
 * case and Unicode form don't matter on macOS and Windows.
 */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  return platform === 'darwin' || platform === 'win32' ? resolved.normalize('NFC').toLowerCase() : resolved;
}

/** Creates the state directory if needed, readable only by this user. */
export async function ensureStateHome(home: string): Promise<void> {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.chmod(home, 0o700);
  }
}

/** The files in a state directory. */
export function statePaths(home: string) {
  return {
    home,
    library: path.join(home, 'library.json'),
    libraryBackup: path.join(home, 'library.json.bak'),
    libraryTemp: path.join(home, 'library.json.tmp'),
    lock: path.join(home, 'lock'),
    torrents: path.join(home, 'torrents'),
    /** `<info hash>.bitfield`: the pieces each torrent had when it last stopped. */
    resume: path.join(home, 'resume'),
    config: path.join(home, 'config.json'),
    log: path.join(home, 'daemon.log'),
  };
}
