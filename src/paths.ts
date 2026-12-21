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
